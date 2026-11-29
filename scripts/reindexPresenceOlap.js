// Membangun ulang index Elasticsearch `pigaru-olap-presences-{tahun}` dari Postgres.
//
// Pemakaian:
//   node scripts/reindexPresenceOlap.js --all            -> dry run semua tahun
//   node scripts/reindexPresenceOlap.js --year=2025      -> dry run satu tahun
//   node scripts/reindexPresenceOlap.js --all --yes      -> hapus & bangun ulang semua index
//   node scripts/reindexPresenceOlap.js --year=2025,2026 --yes
//
// Tanpa --yes script hanya menghitung jumlah dokumen dan tidak mengubah apa pun.
// Index tahun yang diproses dihapus dulu, jadi data dashboard untuk tahun itu
// kosong sebentar selama proses berjalan. Jalankan di luar jam ramai.

const db = require('../database/config/postgresql')
const esClient = require('../pkg/esClient')
const presenceRepository = require('../modules/v1/presence/presenceRepository')
const presenceElasticsearchRepository = require('../modules/v1/presence/presenceElasticsearchRepository')

const BATCH_SIZE = 2000

const parseArgs = (argv) => {
    const args = { all: false, years: [], apply: false }
    argv.forEach((arg) => {
        if (arg === '--all') args.all = true
        else if (arg === '--yes') args.apply = true
        else if (arg.startsWith('--year=')) {
            args.years = arg.slice('--year='.length).split(',').map(Number).filter(Number.isInteger)
        } else {
            throw new Error(`argumen tidak dikenal: ${arg}`)
        }
    })
    if (!args.all && !args.years.length) throw new Error('isi --all atau --year=YYYY')
    if (args.all && args.years.length) throw new Error('pilih salah satu: --all atau --year')
    return args
}

const reindexYear = async (year, apply) => {
    const startedAt = Date.now()
    let total = 0
    for await (const rows of presenceRepository.iterateOlapDocuments({ year }, BATCH_SIZE)) {
        if (apply) await presenceElasticsearchRepository.bulkUpsert(rows)
        total += rows.length
        process.stdout.write(`\r  ${year}: ${total} dokumen`)
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    process.stdout.write(`\r  ${year}: ${total} dokumen ${apply ? 'diindeks' : '(dry run)'} dalam ${seconds} detik\n`)
    return total
}

const main = async () => {
    const args = parseArgs(process.argv.slice(2))
    if (!presenceElasticsearchRepository.isEnabled()) {
        throw new Error('ELASTICSEARCH_ENABLED belum true, Elasticsearch tidak aktif')
    }

    const years = args.all ? await presenceRepository.findEventYears() : args.years
    const existingIndices = await presenceElasticsearchRepository.listIndices()
    const targetIndices = args.all
        ? existingIndices
        : years.map(presenceElasticsearchRepository.indexForYear).filter((name) => existingIndices.includes(name))

    console.log(`Tahun yang diproses : ${years.join(', ') || '-'}`)
    console.log(`Index yang dihapus  : ${targetIndices.join(', ') || '-'}`)
    console.log(args.apply ? 'Mode                : APPLY' : 'Mode                : dry run (tambahkan --yes untuk menjalankan)')

    if (args.apply) {
        await presenceElasticsearchRepository.putIndexTemplate()
        await presenceElasticsearchRepository.deleteIndices(targetIndices)
    }

    let grandTotal = 0
    for (const year of years) {
        grandTotal += await reindexYear(year, args.apply)
    }
    console.log(`Selesai: ${grandTotal} dokumen.`)
}

main()
    .then(() => { process.exitCode = 0 })
    .catch((error) => {
        console.error(`\nGagal: ${error.message}`)
        process.exitCode = 1
    })
    .finally(async () => {
        await db.close()
        await esClient?.close()
    })
