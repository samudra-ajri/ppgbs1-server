const eventConstant = require('../../../constants/eventConstant')
const organizationLevelsConstant = require('../../../constants/organizationLevelsConstant')
const presenceStatusConstant = require('../../../constants/presenceStatusConstant')
const { throwError } = require('../../../utils/errorUtils')
const { makeRedisKey } = require('../../../utils/stringUtils')
const Redis = require('../../../pkg/redis')
const logger = require('../../../pkg/logger')
const dashboardElasticsearchRepository = require('./dashboardElasticsearchRepository')

const dashboardService = {}

const CACHE_TTL_SECONDS = 300
const DAY_MS = 24 * 60 * 60 * 1000
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000

// ---- tanggal (string YYYY-MM-DD, zona WIB) ----

const toDateString = (epochMs) => new Date(epochMs).toISOString().slice(0, 10)
const parseDate = (dateString) => Date.parse(`${dateString}T00:00:00Z`)
const addDays = (dateString, days) => toDateString(parseDate(dateString) + days * DAY_MS)

dashboardService.todayWib = () => toDateString(Date.now() + WIB_OFFSET_MS)
dashboardService.addDays = addDays
dashboardService.daysBetween = (startDate, endDate) => Math.round((parseDate(endDate) - parseDate(startDate)) / DAY_MS) + 1

// Periode pembanding: rentang dengan panjang yang sama tepat sebelum startDate.
const previousPeriod = (startDate, endDate) => {
    const length = dashboardService.daysBetween(startDate, endDate)
    return { startDate: addDays(startDate, -length), endDate: addDays(startDate, -1) }
}

const autoInterval = (startDate, endDate) => {
    const length = dashboardService.daysBetween(startDate, endDate)
    // kegiatan umumnya mingguan, jadi tren harian hanya untuk rentang pendek
    if (length <= 14) return 'day'
    if (length <= 120) return 'week'
    return 'month'
}

// ---- cakupan wilayah dari posisi di token ----

// PPG melihat semua; PPD dikunci ke desanya; PPK dikunci ke kelompoknya.
// Filter ppd/ppk dari query hanya bisa mempersempit, tidak bisa keluar dari cakupan.
const resolveScope = (session, query) => {
    const { orgLevel, orgName, hierarchy = [] } = session.position
    const level = Number(orgLevel)

    if (level === organizationLevelsConstant.ppd) {
        return { level: 'PPD', ppd: orgName, ppk: query.ppk }
    }
    if (level === organizationLevelsConstant.ppk) {
        const ppdIn = hierarchy.map((item) => item.name).filter((name) => name && name !== orgName)
        return { level: 'PPK', ppk: orgName, ppdIn }
    }
    return { level: 'PPG', ppd: query.ppd, ppk: query.ppk }
}

// Daftar per desa hanya berguna kalau cakupannya lebih dari satu desa; per kelompok
// selama cakupannya belum satu kelompok.
const organizationViewsFor = (scope) => ({
    ppd: !scope.ppd && !scope.ppk,
    ppk: !scope.ppk,
})

// Tambahkan persentase periode sebelumnya ke tiap baris (null kalau baris itu belum ada datanya).
const withPreviousRate = (rows, previousRows, keyOf) => {
    const previousRates = new Map(previousRows.map((row) => [keyOf(row), row.attendanceRate]))
    return rows.map((row) => ({ ...row, previousAttendanceRate: previousRates.get(keyOf(row)) ?? null }))
}
const ppkKey = (row) => `${row.ppd}/${row.name}`

// Heatmap per kelompok: satu sel per minggu (atau bulan untuk rentang panjang). Sel tanpa
// kegiatan punya total 0 dan attendanceRate null.
const heatmapIntervalFor = (startDate, endDate) => (dashboardService.daysBetween(startDate, endDate) <= 120 ? 'week' : 'month')

const ppkRows = (ppdAgg) => (ppdAgg?.buckets ?? [])
    .flatMap((ppdBucket) => (ppdBucket.byPpk?.buckets ?? []).map((ppkBucket) => ({
        ...bucketRows({ buckets: [ppkBucket] }, 'name')[0],
        ppd: ppdBucket.key,
        ...(ppkBucket.heatmap ? {
            heatmap: ppkBucket.heatmap.buckets.map((cell) => ({ period: cell.key_as_string ?? cell.key, ...summarize(cell.status) })),
        } : {}),
    })))

// ---- pembentukan respons ----

const round1 = (value) => Math.round(value * 10) / 10

const summarize = (statusAgg) => {
    const counts = { HADIR: 0, IZIN: 0, ALPA: 0 }
    statusAgg?.buckets.forEach((bucket) => { counts[bucket.key] = bucket.doc_count })
    const total = counts.HADIR + counts.IZIN + counts.ALPA
    return {
        total,
        hadir: counts[presenceStatusConstant.HADIR],
        izin: counts[presenceStatusConstant.IZIN],
        alpa: counts[presenceStatusConstant.ALPA],
        attendanceRate: total ? round1((counts.HADIR / total) * 100) : null,
    }
}

const bucketRows = (agg, keyName) => (agg?.buckets ?? []).map((bucket) => ({
    [keyName]: bucket.key_as_string ?? bucket.key,
    ...summarize(bucket.status),
    ...(bucket.events ? { events: bucket.events.value } : {}),
    ...(bucket.generus ? { generus: bucket.generus.value } : {}),
}))

const byRateAsc = (a, b) => (a.attendanceRate ?? 101) - (b.attendanceRate ?? 101) || b.total - a.total

const cached = async (key, compute) => {
    try {
        const hit = await Redis.get(key)
        if (hit) return JSON.parse(hit)
    } catch (error) {
        // Redis bermasalah: lanjut tanpa cache
    }
    const data = await compute()
    try {
        await Redis.store(key, JSON.stringify(data), CACHE_TTL_SECONDS)
    } catch (error) {
        // gagal menyimpan cache tidak boleh menggagalkan request
    }
    return data
}

// Kegagalan Elasticsearch (mati, timeout, query ditolak) dilaporkan sebagai 503
// dengan pesan yang ramah; detail teknisnya hanya masuk log.
const queryElasticsearch = async (event, task) => {
    try {
        return await task()
    } catch (error) {
        logger.error({
            event: event.event,
            status: 'FAILED',
            operation: 'elasticsearch-query',
            message: error.message || error.name,
            reason: error.meta?.body?.error?.type,
        })
        throwError(event.message.failed.unavailable, 503)
    }
}

const ensureEnabled = (event) => {
    if (!dashboardElasticsearchRepository.isEnabled()) throwError(event.message.failed.unavailable, 503)
}

const toFilters = (scope, period, params) => ({
    startDate: period.startDate,
    endDate: period.endDate,
    endDateExclusive: addDays(period.endDate, 1),
    ppd: scope.ppd,
    ppdIn: scope.ppdIn,
    ppk: scope.ppk,
    grade: params.grade,
    eventLevel: params.eventLevel,
})

// params: { startDate, endDate, ppd, ppk, grade, interval }
dashboardService.getPresenceDashboard = async (session, params) => {
    const event = eventConstant.dashboard.presence
    ensureEnabled(event)

    const scope = resolveScope(session, params)
    const period = { startDate: params.startDate, endDate: params.endDate }
    const previous = previousPeriod(period.startDate, period.endDate)
    const interval = params.interval || autoInterval(period.startDate, period.endDate)
    const views = organizationViewsFor(scope)
    const heatmapInterval = heatmapIntervalFor(period.startDate, period.endDate)

    // Versi kunci cache dinaikkan setiap bentuk respons berubah (v8: jumlah kegiatan per jenjang & jenis kelamin).
    const cacheKey = makeRedisKey('dashboard-presence-v8', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), ...period, grade: params.grade?.join('|'), eventLevel: params.eventLevel?.join('|'), interval,
    })

    return cached(cacheKey, async () => {
        const [current, before] = await queryElasticsearch(event, () => Promise.all([
            dashboardElasticsearchRepository.presenceOverview(toFilters(scope, period, params), { withOrganization: views.ppk, interval, heatmapInterval }),
            dashboardElasticsearchRepository.presenceStatusTotals(toFilters(scope, previous, params), { withOrganization: views.ppk }),
        ]))

        const summary = summarize(current.status)
        const previousSummary = summarize(before.status)
        const delta = summary.attendanceRate !== null && previousSummary.attendanceRate !== null
            ? round1(summary.attendanceRate - previousSummary.attendanceRate)
            : null

        return {
            scope: { level: scope.level, ppd: scope.ppd ?? null, ppk: scope.ppk ?? null, grade: params.grade ?? null, eventLevel: params.eventLevel ?? null },
            period: { ...period, interval, heatmapInterval },
            summary: {
                ...summary,
                events: current.events?.value ?? 0,
                generus: current.generus?.value ?? 0,
            },
            previous: { ...previous, ...previousSummary, attendanceRateDelta: delta },
            // tiap titik tren membawa rekap per jenjang: byGradeGroup.cr = { hadir, izin, alpa, total, attendanceRate }
            trend: (current.trend?.buckets ?? []).map((bucket) => ({
                period: bucket.key_as_string ?? bucket.key,
                ...summarize(bucket.status),
                byGradeGroup: Object.fromEntries(Object.entries(bucket.byGradeGroup?.buckets ?? {})
                    .map(([id, groupBucket]) => [id, summarize(groupBucket.status)])),
            })),
            byPpd: views.ppd
                ? withPreviousRate(bucketRows(current.byPpd, 'name'), bucketRows(before.byPpd, 'name'), (row) => row.name).sort(byRateAsc)
                : null,
            byPpk: views.ppk
                ? withPreviousRate(ppkRows(current.byPpd), ppkRows(before.byPpd), ppkKey).sort(byRateAsc)
                : null,
            byGrade: withPreviousRate(bucketRows(current.byGrade, 'grade'), bucketRows(before.byGrade, 'grade'), (row) => row.grade),
            // persentase periode sebelumnya per jenjang: { cr: 71.2, pr: null, ... }
            previousRateByGradeGroup: Object.fromEntries(Object.entries(before.byGradeGroup?.buckets ?? {})
                .map(([id, bucket]) => [id, summarize(bucket.status).attendanceRate])),
            // generus unik per jenjang: { cr: 120, pr: 80, rm: 64, pn: 51, other: 0 }
            generusByGradeGroup: Object.fromEntries(Object.entries(current.byGradeGroup?.buckets ?? {})
                .map(([id, bucket]) => [id, bucket.generus?.value ?? 0])),
            // kegiatan unik per jenjang (kegiatan yang sama bisa diikuti beberapa kelas)
            eventsByGradeGroup: Object.fromEntries(Object.entries(current.byGradeGroup?.buckets ?? {})
                .map(([id, bucket]) => [id, bucket.events?.value ?? 0])),
            byGender: withPreviousRate(bucketRows(current.byGender, 'gender'), bucketRows(before.byGender, 'gender'), (row) => row.gender),
            generatedAt: new Date().toISOString(),
        }
    })
}

// params: { startDate, endDate, ppd, ppk, grade, sort, page, size }
dashboardService.getPresenceGenerus = async (session, params) => {
    const event = eventConstant.dashboard.presenceGenerus
    ensureEnabled(event)

    const scope = resolveScope(session, params)
    const period = { startDate: params.startDate, endDate: params.endDate }
    const options = { sort: params.sort, page: params.page, size: params.size }

    // v3: tambah activity (generus aktif/tidak aktif)
    const cacheKey = makeRedisKey('dashboard-presence-generus-v3', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), ...period, grade: params.grade?.join('|'), eventLevel: params.eventLevel?.join('|'), ...options,
    })

    return cached(cacheKey, async () => {
        const filters = toFilters(scope, period, params)
        const result = await queryElasticsearch(event, () => dashboardElasticsearchRepository.presenceGenerus(filters, {
            sort: options.sort,
            from: (options.page - 1) * options.size,
            size: options.size,
        }))
        const buckets = result.users?.buckets ?? []
        const profiles = await queryElasticsearch(event, () => dashboardElasticsearchRepository.presenceGenerusProfiles(
            filters, buckets.map((bucket) => bucket.key),
        ))

        const data = buckets.map((bucket) => {
            const profile = profiles[bucket.key] ?? {}
            const total = bucket.doc_count
            const hadir = bucket.hadir.doc_count
            return {
                userId: bucket.key,
                userName: profile.userName ?? null,
                gender: profile.userGander ?? null,
                grade: profile.userGrade ?? null,
                ppd: profile.PPD ?? null,
                ppk: profile.PPK ?? null,
                total,
                hadir,
                izin: bucket.izin.doc_count,
                alpa: bucket.alpa.doc_count,
                attendanceRate: total ? round1((hadir / total) * 100) : null,
                lastHadirAt: bucket.hadir.last.value_as_string ?? null,
                alpaStreak: profile.alpaStreak ?? 0,
                alpaStreakIsMinimum: profile.alpaStreakIsMinimum ?? false,
            }
        })
        const total = result.total?.value ?? 0
        // jumlah pasti dari agregasi `activity` (cardinality `total` adalah perkiraan)
        const countedGenerus = result.counted?.count ?? 0
        const activeGenerus = Math.round(result.activeCount?.value ?? 0)

        return {
            scope: { level: scope.level, ppd: scope.ppd ?? null, ppk: scope.ppk ?? null, grade: params.grade ?? null, eventLevel: params.eventLevel ?? null },
            period,
            ...options,
            total,
            activity: {
                threshold: dashboardElasticsearchRepository.ACTIVE_RATE,
                total: countedGenerus,
                active: activeGenerus,
                inactive: countedGenerus - activeGenerus,
            },
            hasNextPage: options.page * options.size < total && data.length === options.size,
            data,
            generatedAt: new Date().toISOString(),
        }
    })
}

// params: { startDate, endDate, ppd, ppk, grade, sort, page, size }
dashboardService.getPresenceEvents = async (session, params) => {
    const event = eventConstant.dashboard.presenceEvents
    ensureEnabled(event)

    const scope = resolveScope(session, params)
    const period = { startDate: params.startDate, endDate: params.endDate }
    const options = { sort: params.sort, page: params.page, size: params.size }

    const cacheKey = makeRedisKey('dashboard-presence-events-v2', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), ...period, grade: params.grade?.join('|'), eventLevel: params.eventLevel?.join('|'), ...options,
    })

    return cached(cacheKey, async () => {
        const filters = toFilters(scope, period, params)
        const result = await queryElasticsearch(event, () => dashboardElasticsearchRepository.presenceEvents(filters, {
            sort: options.sort,
            from: (options.page - 1) * options.size,
            size: options.size,
        }))
        const buckets = result.events?.buckets ?? []
        const infos = await queryElasticsearch(event, () => dashboardElasticsearchRepository.presenceEventInfos(
            filters, buckets.map((bucket) => bucket.key),
        ))

        const data = buckets.map((bucket) => {
            const info = infos[bucket.key] ?? {}
            const total = bucket.doc_count
            const hadir = bucket.hadir.doc_count
            return {
                eventId: bucket.key,
                eventGroupId: info.eventGroupId ?? null,
                name: info.eventName ?? null,
                organizationName: info.eventOrganizationName ?? null,
                startDate: info.eventStartDate ?? bucket.start.value_as_string ?? null,
                endDate: info.eventEndDate ?? null,
                total,
                hadir,
                izin: bucket.izin.doc_count,
                alpa: bucket.alpa.doc_count,
                attendanceRate: total ? round1((hadir / total) * 100) : null,
            }
        })
        const total = result.total?.value ?? 0

        // Rekap per penyelenggara: tingkat yang tidak dipilih di filter tidak ditampilkan;
        // "other" (nama organisasi tanpa awalan tingkat) hanya kalau ada isinya.
        const levelBuckets = result.byLevel?.buckets ?? {}
        const shownLevels = params.eventLevel ?? dashboardElasticsearchRepository.EVENT_LEVELS
        const byLevel = [...shownLevels, 'other']
            .map((level) => ({
                level,
                events: levelBuckets[level]?.events?.value ?? 0,
                ...summarize(levelBuckets[level]?.status),
            }))
            .filter((row) => row.level !== 'other' || row.events > 0)

        return {
            scope: { level: scope.level, ppd: scope.ppd ?? null, ppk: scope.ppk ?? null, grade: params.grade ?? null, eventLevel: params.eventLevel ?? null },
            period,
            ...options,
            total,
            byLevel,
            hasNextPage: options.page * options.size < total && data.length === options.size,
            data,
            generatedAt: new Date().toISOString(),
        }
    })
}

module.exports = dashboardService
