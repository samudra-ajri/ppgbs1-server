const esClient = require('../../../pkg/esClient')
const presenceStatusConstant = require('../../../constants/presenceStatusConstant')

const dashboardElasticsearchRepository = {}

const PRESENCE_INDEX = 'pigaru-olap-presences-*'
const TIME_ZONE = '+07:00'
const DATE_FORMAT = 'yyyy-MM-dd'
// Batas generus yang diurutkan per request (cukup untuk cakupan PPG; tetap di bawah search.max_buckets).
const GENERUS_CANDIDATES = 10000
const EVENT_CANDIDATES = 10000
// Dashboard harus cepat gagal kalau Elasticsearch lambat/mati, jangan menggantung puluhan detik.
const SEARCH_OPTIONS = { requestTimeout: 10000, maxRetries: 1 }

dashboardElasticsearchRepository.isEnabled = () => Boolean(esClient)

// filters: { startDate, endDateExclusive (YYYY-MM-DD), ppd, ppdIn, ppk, grade (array), eventLevel (array) }
const buildQuery = (filters) => {
    const filter = [{
        range: {
            eventStartDate: {
                gte: filters.startDate,
                lt: filters.endDateExclusive,
                format: DATE_FORMAT,
                time_zone: TIME_ZONE,
            },
        },
    }]
    if (filters.ppd) filter.push({ term: { PPD: filters.ppd } })
    if (filters.ppdIn?.length) filter.push({ terms: { PPD: filters.ppdIn } })
    if (filters.ppk) filter.push({ term: { PPK: filters.ppk } })
    if (filters.grade?.length) filter.push({ terms: { userGrade: filters.grade } })
    // Tingkat penyelenggara kegiatan dari awalan nama organisasinya ("PPG ...", "PPD ...", "PPK ...");
    // index belum menyimpan level organisasi kegiatan sebagai field tersendiri.
    if (filters.eventLevel?.length) {
        filter.push({
            bool: {
                should: filters.eventLevel.map((level) => ({ prefix: { eventOrganizationName: `${level} ` } })),
                minimum_should_match: 1,
            },
        })
    }
    return { bool: { filter } }
}

const statusAgg = { terms: { field: 'presenceStatus', size: 10 } }

// Jenjang kelas (sama dengan GRADE_GROUPS di web). Dipakai untuk menghitung generus unik per
// jenjang: menjumlahkan generus per kelas bisa menghitung ganda generus yang naik kelas di periode itu.
const GRADE_GROUPS = {
    cr: ['Paud/TK', 'CR1', 'CR2', 'CR3', 'CR4', 'CR5', 'CR6'],
    pr: ['PR1', 'PR2', 'PR3'],
    rm: ['RM1', 'RM2', 'RM3'],
    pn: ['PN1', 'PN2', 'PN3', 'PN4'],
}
const generusAgg = { cardinality: { field: 'userId' } }
const eventsAgg = { cardinality: { field: 'eventId' } }
dashboardElasticsearchRepository.GRADE_GROUPS = GRADE_GROUPS
const gradeGroupFilters = Object.fromEntries(Object.entries(GRADE_GROUPS).map(([id, grades]) => [id, { terms: { userGrade: grades } }]))

const organizationMetrics = {
    status: statusAgg,
    events: { cardinality: { field: 'eventId' } },
    generus: { cardinality: { field: 'userId' } },
}

dashboardElasticsearchRepository.presenceOverview = async (filters, options) => {
    const { withOrganization, interval, heatmapInterval } = options
    const aggs = {
        status: statusAgg,
        events: { cardinality: { field: 'eventId' } },
        generus: { cardinality: { field: 'userId' } },
        trend: {
            date_histogram: {
                field: 'eventStartDate',
                calendar_interval: interval,
                time_zone: TIME_ZONE,
                format: DATE_FORMAT,
                min_doc_count: 0,
                extended_bounds: { min: filters.startDate, max: filters.endDate },
            },
            // garis tren per jenjang
            aggs: { status: statusAgg, byGradeGroup: { filters: { filters: gradeGroupFilters }, aggs: { status: statusAgg } } },
        },
        byGrade: { terms: { field: 'userGrade', size: 30 }, aggs: { status: statusAgg, generus: generusAgg, events: eventsAgg } },
        byGradeGroup: {
            filters: {
                filters: gradeGroupFilters,
                other_bucket_key: 'other',
            },
            aggs: { generus: generusAgg, events: eventsAgg },
        },
        byGender: { terms: { field: 'userGander', size: 5 }, aggs: { status: statusAgg, generus: generusAgg, events: eventsAgg } },
        // nama penyelenggara yang punya kegiatan (untuk desa/kelompok yang belum mengadakan kegiatan)
        organizers: { terms: { field: 'eventOrganizationName', size: ORGANIZER_CANDIDATES } },
    }

    // Per desa, dan per kelompok di dalam desanya (nama kelompok bisa sama di desa berbeda).
    if (withOrganization) {
        aggs.byPpd = {
            terms: { field: 'PPD', size: 200 },
            aggs: {
                ...organizationMetrics,
                byPpk: {
                    terms: { field: 'PPK', size: 500 },
                    aggs: {
                        ...organizationMetrics,
                        // heatmap kelompok × minggu/bulan
                        heatmap: {
                            date_histogram: {
                                field: 'eventStartDate',
                                calendar_interval: heatmapInterval,
                                time_zone: TIME_ZONE,
                                format: DATE_FORMAT,
                                min_doc_count: 0,
                                extended_bounds: { min: filters.startDate, max: filters.endDate },
                            },
                            aggs: { status: statusAgg },
                        },
                    },
                },
            },
        }
    }

    const response = await esClient.search({
        index: PRESENCE_INDEX,
        size: 0,
        track_total_hits: true,
        query: buildQuery(filters),
        aggs,
    }, SEARCH_OPTIONS)
    // tanpa index yang cocok (mis. sebelum reindex pertama) aggregations tidak ada
    return response.aggregations ?? {}
}

// Rekap periode pembanding: total + per kelas, jenjang, jenis kelamin, desa/kelompok
// (untuk panah naik/turun tiap baris). Tanpa tren & jumlah generus supaya tetap ringan.
dashboardElasticsearchRepository.presenceStatusTotals = async (filters, { withOrganization } = {}) => {
    const aggs = {
        status: statusAgg,
        byGrade: { terms: { field: 'userGrade', size: 30 }, aggs: { status: statusAgg } },
        byGradeGroup: { filters: { filters: gradeGroupFilters, other_bucket_key: 'other' }, aggs: { status: statusAgg } },
        byGender: { terms: { field: 'userGander', size: 5 }, aggs: { status: statusAgg } },
    }
    if (withOrganization) {
        aggs.byPpd = {
            terms: { field: 'PPD', size: 200 },
            aggs: { status: statusAgg, byPpk: { terms: { field: 'PPK', size: 500 }, aggs: { status: statusAgg } } },
        }
    }
    const response = await esClient.search({
        index: PRESENCE_INDEX,
        size: 0,
        query: buildQuery(filters),
        aggs,
    }, SEARCH_OPTIONS)
    // tanpa index yang cocok (mis. sebelum reindex pertama) aggregations tidak ada
    return response.aggregations ?? {}
}

// Semua generus di cakupan dengan persentase hadirnya, diurutkan & dipotong per halaman di ES.
// Profil (nama, kelas, wilayah) diambil terpisah hanya untuk generus di halaman itu, supaya
// top_hits tidak dihitung untuk ribuan generus.
// sort: 'asc' = kehadiran terendah dulu (yang perlu perhatian), 'desc' = tertinggi dulu.
// Generus aktif = persentase hadir di periode ini >= ACTIVE_RATE.
const ACTIVE_RATE = 60
dashboardElasticsearchRepository.ACTIVE_RATE = ACTIVE_RATE

dashboardElasticsearchRepository.presenceGenerus = async (filters, { sort, from, size }) => {
    const tieBreak = sort === 'asc'
        ? [{ 'alpa>_count': { order: 'desc' } }, { _count: { order: 'desc' } }]
        : [{ 'hadir>_count': { order: 'desc' } }, { _count: { order: 'desc' } }]
    const response = await esClient.search({
        index: PRESENCE_INDEX,
        size: 0,
        query: buildQuery(filters),
        aggs: {
            total: { cardinality: { field: 'userId', precision_threshold: GENERUS_CANDIDATES } },
            users: {
                terms: { field: 'userId', size: GENERUS_CANDIDATES },
                aggs: {
                    alpa: { filter: { term: { presenceStatus: presenceStatusConstant.ALPA } } },
                    izin: { filter: { term: { presenceStatus: presenceStatusConstant.IZIN } } },
                    hadir: {
                        filter: { term: { presenceStatus: presenceStatusConstant.HADIR } },
                        aggs: { last: { max: { field: 'eventStartDate' } } },
                    },
                    rate: {
                        bucket_script: {
                            buckets_path: { hadir: 'hadir>_count', total: '_count' },
                            script: 'params.total > 0 ? params.hadir * 100.0 / params.total : 0',
                        },
                    },
                    page: {
                        bucket_sort: {
                            sort: [{ rate: { order: sort } }, ...tieBreak],
                            from,
                            size,
                        },
                    },
                },
            },
            // Hitung generus aktif dari semua generus (agregasi terpisah, karena `users` sudah dipotong per halaman).
            activity: {
                terms: { field: 'userId', size: GENERUS_CANDIDATES },
                aggs: {
                    hadir: { filter: { term: { presenceStatus: presenceStatusConstant.HADIR } } },
                    isActive: {
                        bucket_script: {
                            buckets_path: { hadir: 'hadir>_count', total: '_count' },
                            script: { source: 'params.total > 0 && params.hadir * 100.0 / params.total >= params.min ? 1 : 0', params: { min: ACTIVE_RATE } },
                        },
                    },
                },
            },
            activeCount: { sum_bucket: { buckets_path: 'activity>isActive' } },
            counted: { stats_bucket: { buckets_path: 'activity>_count' } },
        },
    }, SEARCH_OPTIONS)
    // tanpa index yang cocok (mis. sebelum reindex pertama) aggregations tidak ada
    return response.aggregations ?? {}
}

// Profil terbaru (di periode yang sama) untuk daftar userId, plus status absensi terakhirnya
// (terbaru dulu) untuk menghitung alpa berturut-turut.
const RECENT_PRESENCES = 10
dashboardElasticsearchRepository.presenceGenerusProfiles = async (filters, userIds) => {
    if (!userIds.length) return {}
    const query = buildQuery(filters)
    query.bool.filter.push({ terms: { userId: userIds } })
    const response = await esClient.search({
        index: PRESENCE_INDEX,
        size: 0,
        query,
        aggs: {
            users: {
                terms: { field: 'userId', size: userIds.length },
                aggs: {
                    profile: {
                        top_hits: {
                            size: RECENT_PRESENCES,
                            sort: [{ eventStartDate: { order: 'desc' } }],
                            _source: ['userName', 'userGander', 'userGrade', 'PPD', 'PPK', 'presenceStatus'],
                        },
                    },
                },
            },
        },
    }, SEARCH_OPTIONS)
    return Object.fromEntries((response.aggregations?.users?.buckets ?? []).map((bucket) => {
        const hits = bucket.profile.hits.hits.map((hit) => hit._source ?? {})
        const firstNotAlpa = hits.findIndex((hit) => hit.presenceStatus !== presenceStatusConstant.ALPA)
        return [bucket.key, {
            ...(hits[0] ?? {}),
            // jumlah ALPA berturut-turut dari kegiatan terakhir (maksimal RECENT_PRESENCES)
            alpaStreak: firstNotAlpa === -1 ? hits.length : firstNotAlpa,
            // true = semua absensi yang dicek ALPA, jadi alpa berturut-turutnya bisa lebih panjang
            alpaStreakIsMinimum: firstNotAlpa === -1 && hits.length === RECENT_PRESENCES,
        }]
    }))
}

// Kegiatan di periode & cakupan dengan rekap kehadiran generus (yang lolos filter wilayah/kelas).
// sort: 'latest' = tanggal kegiatan terbaru dulu, 'asc' / 'desc' = persentase hadir.
// Info kegiatan (nama, penyelenggara) diambil terpisah hanya untuk halaman itu.
// Tingkat penyelenggara diambil dari awalan nama organisasinya ("PPG ...", "PPD ...", "PPK ...").
const EVENT_LEVELS = ['PPG', 'PPD', 'PPK']
dashboardElasticsearchRepository.EVENT_LEVELS = EVENT_LEVELS
const eventLevelFilters = Object.fromEntries(EVENT_LEVELS.map((level) => [level, { prefix: { eventOrganizationName: `${level} ` } }]))

const ORGANIZER_CANDIDATES = 500

const EVENT_SORTS = {
    latest: [{ start: { order: 'desc' } }, { _key: { order: 'desc' } }],
    asc: [{ rate: { order: 'asc' } }, { 'alpa>_count': { order: 'desc' } }, { start: { order: 'desc' } }],
    desc: [{ rate: { order: 'desc' } }, { 'hadir>_count': { order: 'desc' } }, { start: { order: 'desc' } }],
}

// organizer: nama penyelenggara; kalau diisi, hanya total & daftar kegiatan (agregasi "list") yang disaring.
dashboardElasticsearchRepository.presenceEvents = async (filters, { sort, from, size, organizer }) => {
    const response = await esClient.search({
        index: PRESENCE_INDEX,
        size: 0,
        query: buildQuery(filters),
        aggs: {
            // rekap per tingkat penyelenggara (seluruh periode, tidak ikut paging)
            byLevel: {
                filters: { filters: eventLevelFilters, other_bucket_key: 'other' },
                aggs: {
                    events: { cardinality: { field: 'eventId', precision_threshold: EVENT_CANDIDATES } },
                    status: { terms: { field: 'presenceStatus', size: 10 } },
                },
            },
            // rekap per organisasi penyelenggara (nama diawali PPG/PPD/PPK), seluruh periode
            byOrganizer: {
                terms: { field: 'eventOrganizationName', size: ORGANIZER_CANDIDATES },
                aggs: {
                    events: { cardinality: { field: 'eventId', precision_threshold: EVENT_CANDIDATES } },
                    generus: { cardinality: { field: 'userId' } },
                    status: { terms: { field: 'presenceStatus', size: 10 } },
                },
            },
            list: {
                filter: organizer ? { term: { eventOrganizationName: organizer } } : { match_all: {} },
                aggs: {
                    total: { cardinality: { field: 'eventId', precision_threshold: EVENT_CANDIDATES } },
                    events: {
                        terms: { field: 'eventId', size: EVENT_CANDIDATES },
                        aggs: {
                            start: { min: { field: 'eventStartDate' } },
                            alpa: { filter: { term: { presenceStatus: presenceStatusConstant.ALPA } } },
                            izin: { filter: { term: { presenceStatus: presenceStatusConstant.IZIN } } },
                            hadir: { filter: { term: { presenceStatus: presenceStatusConstant.HADIR } } },
                            rate: {
                                bucket_script: {
                                    buckets_path: { hadir: 'hadir>_count', total: '_count' },
                                    script: 'params.total > 0 ? params.hadir * 100.0 / params.total : 0',
                                },
                            },
                            page: { bucket_sort: { sort: EVENT_SORTS[sort], from, size } },
                        },
                    },
                },
            },
        },
    }, SEARCH_OPTIONS)
    // tanpa index yang cocok (mis. sebelum reindex pertama) aggregations tidak ada
    return response.aggregations ?? {}
}

dashboardElasticsearchRepository.presenceEventInfos = async (filters, eventIds) => {
    if (!eventIds.length) return {}
    const query = buildQuery(filters)
    query.bool.filter.push({ terms: { eventId: eventIds } })
    const response = await esClient.search({
        index: PRESENCE_INDEX,
        size: 0,
        query,
        aggs: {
            events: {
                terms: { field: 'eventId', size: eventIds.length },
                aggs: {
                    info: {
                        top_hits: {
                            size: 1,
                            _source: ['eventName', 'eventStartDate', 'eventEndDate', 'eventOrganizationName', 'eventGroupId'],
                        },
                    },
                },
            },
        },
    }, SEARCH_OPTIONS)
    return Object.fromEntries((response.aggregations?.events?.buckets ?? [])
        .map((bucket) => [bucket.key, bucket.info.hits.hits[0]?._source ?? {}]))
}

module.exports = dashboardElasticsearchRepository
