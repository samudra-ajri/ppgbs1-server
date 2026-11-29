const config = require('../../../config')
const esClient = require('../../../pkg/esClient')

const presenceElasticsearchRepository = {}

const INDEX_PREFIX = 'pigaru-olap-presences'
const INDEX_PATTERN = `${INDEX_PREFIX}-*`
const TEMPLATE_NAME = INDEX_PREFIX
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000

// Visualisasi Kibana yang sudah ada (dashboard di pigaru.site) memakai field
// `<nama>.keyword` dari mapping dinamis lama, jadi sub-field `.keyword`
// dipertahankan. Kode server memakai field root.
const keyword = { type: 'keyword', fields: { keyword: { type: 'keyword' } } }
const searchableKeyword = { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 256 } } }
const date = { type: 'date' }

// Nama field (termasuk "userGander" dan "userisMuballigh") dipertahankan
// supaya visualisasi Kibana yang sudah ada tetap bisa menemukan field-nya.
const MAPPINGS = {
    dynamic: false,
    properties: {
        userId: keyword,
        eventId: keyword,
        eventGroupId: keyword,
        presenceStatus: keyword,
        presenceCreatedAt: date,
        eventName: searchableKeyword,
        eventStartDate: date,
        eventEndDate: date,
        eventOrganizationName: keyword,
        eventGrades: { type: 'integer' },
        userName: searchableKeyword,
        userGander: keyword,
        userisMuballigh: { type: 'boolean' },
        userGrade: keyword,
        PPK: keyword,
        PPD: keyword,
        totalPresenceGroupEvent: { type: 'integer' },
        timestamp: date,
    },
}

presenceElasticsearchRepository.isEnabled = () => Boolean(esClient)

// Index ditentukan dari tahun kegiatan (WIB), bukan dari waktu penulisan,
// supaya absensi yang diubah belakangan tetap berada di index tahun kegiatannya.
presenceElasticsearchRepository.indexForYear = (year) => `${INDEX_PREFIX}-${year}`

const yearOf = (epochMs) => {
    const value = Number(epochMs)
    const base = Number.isFinite(value) && value > 0 ? value : Date.now()
    return new Date(base + WIB_OFFSET_MS).getUTCFullYear()
}

const indexFor = (row) => presenceElasticsearchRepository.indexForYear(yearOf(row.eventStartDate))

const documentId = (eventId, userId) => `${eventId}_${userId}`

const toIsoDate = (epochMs) => (epochMs ? new Date(Number(epochMs)).toISOString() : null)

const toDocument = (row, timestamp) => ({
    ...row,
    userId: String(row.userId),
    eventId: String(row.eventId),
    eventGroupId: row.eventGroupId ? String(row.eventGroupId) : null,
    presenceCreatedAt: toIsoDate(row.presenceCreatedAt),
    eventStartDate: toIsoDate(row.eventStartDate),
    eventEndDate: toIsoDate(row.eventEndDate),
    totalPresenceGroupEvent: Number(row.totalPresenceGroupEvent ?? 0),
    timestamp,
})

presenceElasticsearchRepository.putIndexTemplate = async () => {
    await esClient.indices.putIndexTemplate({
        name: TEMPLATE_NAME,
        index_patterns: [INDEX_PATTERN],
        template: {
            settings: { number_of_shards: 1 },
            mappings: MAPPINGS,
        },
    })
}

// Elasticsearch 8 menolak delete dengan wildcard secara default
// (action.destructive_requires_name), jadi nama index dicari dulu.
// Hanya index tahunan (`pigaru-olap-presences-YYYY`) yang dikelola di sini.
// Index lain dengan prefix yang sama (mis. salinan manual `-2025.1`) tidak disentuh.
const YEARLY_INDEX_REGEX = new RegExp(`^${INDEX_PREFIX}-\\d{4}$`)

presenceElasticsearchRepository.listIndices = async () => {
    const response = await esClient.indices.get({ index: INDEX_PATTERN, ignore_unavailable: true, allow_no_indices: true })
    return Object.keys(response).filter((name) => YEARLY_INDEX_REGEX.test(name)).sort()
}

presenceElasticsearchRepository.deleteIndices = async (indexNames) => {
    if (!indexNames.length) return
    await esClient.indices.delete({ index: indexNames, ignore_unavailable: true })
}

presenceElasticsearchRepository.upsert = async (row) => {
    if (!esClient || !row) return
    await esClient.index({
        index: indexFor(row),
        id: documentId(row.eventId, row.userId),
        document: toDocument(row, new Date().toISOString()),
    })
}

// Elasticsearch di belakang nginx (client_max_body_size default 1 MB), jadi
// request bulk dipecah berdasarkan ukuran byte, bukan jumlah dokumen.
const toBulkChunks = (rows) => {
    const timestamp = new Date().toISOString()
    const chunks = []
    let current = []
    let currentBytes = 0

    rows.forEach((row) => {
        const action = { index: { _index: indexFor(row), _id: documentId(row.eventId, row.userId) } }
        const document = toDocument(row, timestamp)
        const bytes = Buffer.byteLength(JSON.stringify(action)) + Buffer.byteLength(JSON.stringify(document)) + 2
        if (current.length && currentBytes + bytes > config.ELASTICSEARCH_BULK_MAX_BYTES) {
            chunks.push(current)
            current = []
            currentBytes = 0
        }
        current.push(action, document)
        currentBytes += bytes
    })
    if (current.length) chunks.push(current)
    return chunks
}

presenceElasticsearchRepository.bulkUpsert = async (rows, options = {}) => {
    if (!esClient || !rows.length) return { indexed: 0, failed: 0 }
    let failed = 0
    let sample = null

    for (const operations of toBulkChunks(rows)) {
        const response = await esClient.bulk({ operations, refresh: options.refresh ?? false })
        if (!response.errors) continue
        const failedItems = response.items.filter((item) => item.index?.error)
        failed += failedItems.length
        sample = sample || failedItems[0]?.index.error
    }

    if (failed) {
        const error = new Error(`bulk upsert: ${failed}/${rows.length} gagal (${sample.type}: ${sample.reason})`)
        error.indexed = rows.length - failed
        error.failed = failed
        throw error
    }

    return { indexed: rows.length, failed: 0 }
}

// Total kehadiran dalam satu grup kegiatan disalin ke setiap dokumen milik user
// di grup tersebut, sehingga semua dokumen lain di grup ikut diperbarui.
presenceElasticsearchRepository.updateGroupTotal = async (userId, eventGroupId, totalPresenceGroupEvent) => {
    if (!esClient || !eventGroupId) return
    await esClient.updateByQuery({
        index: INDEX_PATTERN,
        conflicts: 'proceed',
        script: {
            source: 'ctx._source.totalPresenceGroupEvent = params.total',
            params: { total: Number(totalPresenceGroupEvent ?? 0) },
            lang: 'painless',
        },
        query: {
            bool: {
                filter: [
                    { term: { eventGroupId: String(eventGroupId) } },
                    { term: { userId: String(userId) } },
                ],
            },
        },
    })
}

// Dihapus lewat query (bukan _id) supaya dokumen lama yang ditulis dengan
// _id acak sebelum reindex juga ikut terhapus.
presenceElasticsearchRepository.deleteOne = async (eventId, userId) => {
    if (!esClient) return
    await esClient.deleteByQuery({
        index: INDEX_PATTERN,
        conflicts: 'proceed',
        query: {
            bool: {
                filter: [
                    { term: { eventId: String(eventId) } },
                    { term: { userId: String(userId) } },
                ],
            },
        },
    })
}

presenceElasticsearchRepository.deleteByEvent = async (eventId) => {
    if (!esClient) return
    await esClient.deleteByQuery({
        index: INDEX_PATTERN,
        conflicts: 'proceed',
        query: { term: { eventId: String(eventId) } },
    })
}

module.exports = presenceElasticsearchRepository
