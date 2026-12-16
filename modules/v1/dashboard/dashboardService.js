const eventConstant = require('../../../constants/eventConstant')
const organizationLevelsConstant = require('../../../constants/organizationLevelsConstant')
const presenceStatusConstant = require('../../../constants/presenceStatusConstant')
const { throwError } = require('../../../utils/errorUtils')
const { makeRedisKey } = require('../../../utils/stringUtils')
const Redis = require('../../../pkg/redis')
const logger = require('../../../pkg/logger')
const dashboardElasticsearchRepository = require('./dashboardElasticsearchRepository')
const dashboardCompletionRepository = require('./dashboardCompletionRepository')
const dashboardOrganizationRepository = require('./dashboardOrganizationRepository')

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

    // Versi kunci cache dinaikkan setiap bentuk respons berubah (v8: jumlah kegiatan per jenjang & jenis kelamin;
    // v9: desa/kelompok yang belum mengadakan kegiatan).
    const cacheKey = makeRedisKey('dashboard-presence-v9', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), ...period, grade: params.grade?.join('|'), eventLevel: params.eventLevel?.join('|'), interval,
    })

    return cached(cacheKey, async () => {
        const [current, before] = await queryElasticsearch(event, () => Promise.all([
            dashboardElasticsearchRepository.presenceOverview(toFilters(scope, period, params), { withOrganization: views.ppk, interval, heatmapInterval }),
            dashboardElasticsearchRepository.presenceStatusTotals(toFilters(scope, previous, params), { withOrganization: views.ppk }),
        ]))

        const summary = summarize(current.status)
        const previousSummary = summarize(before.status)
        const organizersWithoutEvents = withoutEvents(
            current.organizers,
            params.eventLevel ?? dashboardElasticsearchRepository.EVENT_LEVELS,
            await organizationsInScope(event, scope),
        )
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
            organizersWithoutEvents,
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

// ---- kegiatan per penyelenggara ----

const organizationsCached = (event) => cached(makeRedisKey('dashboard-organizations-v1', {}), async () => {
    try {
        return await dashboardOrganizationRepository.findPpdPpk()
    } catch (error) {
        logger.error({ event: event.event, status: 'FAILED', operation: 'postgres-query', message: error.message || error.name })
        return null
    }
})

// Desa & kelompok di cakupan; null kalau daftar organisasi gagal dimuat (rekap tetap tampil tanpa baris 0).
const organizationsInScope = async (event, scope) => {
    const organizations = await organizationsCached(event)
    if (!organizations) return null
    const ppks = organizations.filter((org) => Number(org.level) === organizationLevelsConstant.ppk)
    const inScope = (org) => (!scope.ppd || org.ppd === scope.ppd) && (!scope.ppdIn?.length || scope.ppdIn.includes(org.ppd))
    const scopedPpks = ppks.filter((org) => inScope(org) && (!scope.ppk || org.name === scope.ppk))
    const ppdNames = new Set(scope.ppk ? scopedPpks.map((org) => org.ppd) : [])
    return {
        all: organizations,
        PPD: organizations.filter((org) => Number(org.level) === organizationLevelsConstant.ppd
            && (scope.ppk ? ppdNames.has(org.name) : inScope(org))),
        PPK: scopedPpks,
    }
}

// Satu daftar per tingkat yang ditampilkan: penyelenggara yang punya kegiatan (dari agregasi ES) +
// desa/kelompok di cakupan yang belum mengadakan kegiatan (events 0). Urut kegiatan terbanyak.
// Catatan: kegiatan dihitung dari kehadiran generus di cakupan & filter, sama seperti daftar kegiatan.
const buildOrganizerRows = (organizerAgg, shownLevels, scope, organizations) => {
    const ppdOf = new Map((organizations?.all ?? []).map((org) => [org.name, org.ppd]))
    const byOrganizer = Object.fromEntries(shownLevels.map((level) => [level, new Map()]))
    ;(organizerAgg?.buckets ?? []).forEach((bucket) => {
        const level = dashboardElasticsearchRepository.EVENT_LEVELS.find((item) => bucket.key.startsWith(`${item} `))
        if (!byOrganizer[level]) return
        byOrganizer[level].set(bucket.key, {
            name: bucket.key,
            ppd: level === 'PPK' ? ppdOf.get(bucket.key) ?? null : null,
            events: bucket.events.value,
            generus: bucket.generus.value,
            ...summarize(bucket.status),
        })
    })
    ;['PPD', 'PPK'].forEach((level) => {
        if (!byOrganizer[level]) return
        ;(organizations?.[level] ?? []).forEach((org) => {
            if (byOrganizer[level].has(org.name)) return
            byOrganizer[level].set(org.name, {
                name: org.name,
                ppd: level === 'PPK' ? org.ppd ?? null : null,
                events: 0,
                generus: 0,
                ...summarize(null),
            })
        })
    })
    return Object.fromEntries(Object.entries(byOrganizer).map(([level, rows]) => [
        level,
        [...rows.values()].sort((a, b) => b.events - a.events
            || (b.attendanceRate ?? -1) - (a.attendanceRate ?? -1) || a.name.localeCompare(b.name)),
    ]))
}

// Desa & kelompok di cakupan yang belum mengadakan kegiatan (tidak ada kegiatan dengan kehadiran generus
// di cakupan & filter): { PPD: { total, rows: [{ name, ppd }] }, PPK: {...} }. Tingkat yang tidak dipilih di
// filter penyelenggara bernilai null (kegiatannya memang tidak dihitung); null juga kalau daftar organisasi gagal dimuat.
const withoutEvents = (organizerAgg, shownLevels, organizations) => {
    const withEventNames = new Set((organizerAgg?.buckets ?? []).map((bucket) => bucket.key))
    return Object.fromEntries(['PPD', 'PPK'].map((level) => {
        if (!organizations || !shownLevels.includes(level)) return [level, null]
        const all = organizations[level]
        return [level, {
            total: all.length,
            rows: all.filter((org) => !withEventNames.has(org.name)).map((org) => ({ name: org.name, ppd: org.ppd ?? null })),
        }]
    }))
}

// params: { startDate, endDate, ppd, ppk, grade, sort, page, size }
dashboardService.getPresenceEvents = async (session, params) => {
    const event = eventConstant.dashboard.presenceEvents
    ensureEnabled(event)

    const scope = resolveScope(session, params)
    const period = { startDate: params.startDate, endDate: params.endDate }
    const options = { sort: params.sort, page: params.page, size: params.size }

    const cacheKey = makeRedisKey('dashboard-presence-events-v4', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), ...period, grade: params.grade?.join('|'), eventLevel: params.eventLevel?.join('|'), ...options,
        organizer: params.organizer,
    })

    return cached(cacheKey, async () => {
        const filters = toFilters(scope, period, params)
        const result = await queryElasticsearch(event, () => dashboardElasticsearchRepository.presenceEvents(filters, {
            organizer: params.organizer,
            sort: options.sort,
            from: (options.page - 1) * options.size,
            size: options.size,
        }))
        const buckets = result.list?.events?.buckets ?? []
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
        const total = result.list?.total?.value ?? 0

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

        const byOrganizer = buildOrganizerRows(result.byOrganizer, shownLevels, scope, await organizationsInScope(event, scope))

        return {
            scope: { level: scope.level, ppd: scope.ppd ?? null, ppk: scope.ppk ?? null, grade: params.grade ?? null, eventLevel: params.eventLevel ?? null },
            organizer: params.organizer ?? null,
            period,
            ...options,
            total,
            byLevel,
            byOrganizer,
            hasNextPage: options.page * options.size < total && data.length === options.size,
            data,
            generatedAt: new Date().toISOString(),
        }
    })
}

// ---- capaian target materi (Postgres) ----

// Urutan sama dengan students.grade (0 = Paud/TK ... 16 = PN4).
const GRADE_LABELS = ['Paud/TK', 'CR1', 'CR2', 'CR3', 'CR4', 'CR5', 'CR6', 'PR1', 'PR2', 'PR3', 'RM1', 'RM2', 'RM3', 'PN1', 'PN2', 'PN3', 'PN4']
dashboardService.GRADE_LABELS = GRADE_LABELS
const GRADE_GROUP_OF = Object.fromEntries(Object.entries(dashboardElasticsearchRepository.GRADE_GROUPS)
    .flatMap(([id, grades]) => grades.map((grade) => [grade, id])))
const COMPLETION_THRESHOLD = 60

const queryDatabase = async (event, task) => {
    try {
        return await task()
    } catch (error) {
        logger.error({
            event: event.event,
            status: 'FAILED',
            operation: 'postgres-query',
            message: error.message || error.name,
        })
        throwError(event.message.failed.unavailable, 503)
    }
}

// Rata-rata capaian per generus (bukan total materi tercapai ÷ total target): jumlah target antar
// jenjang sangat timpang (CR belasan materi, PN ribuan), jadi tiap generus dihitung setara.
const completionGroup = (users) => {
    const counted = users.filter((user) => user.completionRate !== null)
    const sum = counted.reduce((total, user) => total + user.completionRate, 0)
    return {
        generus: users.length,
        withTarget: counted.length,
        completionRate: counted.length ? round1(sum / counted.length) : null,
        // jumlah generus yang sudah menyelesaikan semua target / mencapai ambang
        complete: counted.filter((user) => user.completed >= user.targeted).length,
        aboveThreshold: counted.filter((user) => user.completionRate >= COMPLETION_THRESHOLD).length,
        // punya target tapi belum mencentang satu pun
        notStarted: counted.filter((user) => user.completed === 0).length,
    }
}

const groupUsers = (users, keyOf) => {
    const groups = new Map()
    users.forEach((user) => {
        const key = keyOf(user)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(user)
    })
    return groups
}

// nama sebagai pembanding terakhir supaya urutan tetap (baris dari database tidak berurutan)
const byCompletionAsc = (a, b) => (a.completionRate ?? 101) - (b.completionRate ?? 101) || b.generus - a.generus
    || `${a.ppd ?? ''}/${a.name}`.localeCompare(`${b.ppd ?? ''}/${b.name}`)

// userRows: satu baris per generus (targeted & completed bulan itu); categoryRows: ringkasan per kategori
// dari database (generus, targeted, rateSum). Lihat dashboardCompletionRepository.targetCompletionRows.
const buildCompletionDashboard = (userRows, categoryRows) => {
    const userMap = new Map()
    userRows.forEach((row) => {
        if (userMap.has(row.userId)) return
        userMap.set(row.userId, {
            userId: Number(row.userId),
            userName: row.name,
            gender: row.gender,
            grade: GRADE_LABELS[row.grade] ?? null,
            ppd: row.ppd,
            ppk: row.ppk,
            targeted: row.targeted,
            completed: row.completed,
        })
    })
    const users = [...userMap.values()].map((user) => ({
        ...user,
        completionRate: user.targeted ? round1((user.completed / user.targeted) * 100) : null,
    }))

    const rowsBy = (keyOf, toRow) => [...groupUsers(users, keyOf)]
        .filter(([key]) => key !== null && key !== undefined)
        .map(([key, members]) => ({ ...toRow(key, members), ...completionGroup(members) }))

    // target per generus di satu kelas selalu sama (target ditentukan per kelas)
    const byGrade = rowsBy((user) => user.grade, (grade, members) => ({
        grade,
        targetPerGenerus: members[0].targeted,
    }))

    return {
        summary: completionGroup(users),
        threshold: COMPLETION_THRESHOLD,
        byGrade,
        byGradeGroup: rowsBy((user) => GRADE_GROUP_OF[user.grade] ?? 'other', (id) => ({ id })),
        byGender: rowsBy((user) => user.gender, (gender) => ({ gender })),
        byPpd: rowsBy((user) => user.ppd, (name) => ({ name })).sort(byCompletionAsc),
        byPpk: rowsBy((user) => (user.ppk ? `${user.ppd}/${user.ppk}` : null), (key, members) => ({ name: members[0].ppk, ppd: members[0].ppd }))
            .sort(byCompletionAsc),
        byCategory: categoryRows
            .map((category) => ({
                subject: category.subject,
                category: category.category,
                generus: category.generus,
                targetPerGenerus: round1(category.targeted / category.generus),
                completionRate: round1(category.rateSum / category.generus),
            }))
            .sort((a, b) => a.subject.localeCompare(b.subject) || a.category.localeCompare(b.category)),
        users,
    }
}

// Bulan sebelum month/year (Januari -> Desember tahun lalu).
const previousTargetMonth = ({ month, year }) => (month === 1 ? { month: 12, year: year - 1 } : { month: month - 1, year })

// Tambahkan previousCompletionRate ke tiap baris dari hasil bulan sebelumnya (null kalau tidak ada).
const withPreviousCompletion = (rows, previousRows, keyOf) => {
    const previousRates = new Map((previousRows ?? []).map((row) => [keyOf(row), row.completionRate]))
    return rows.map((row) => ({ ...row, previousCompletionRate: previousRates.get(keyOf(row)) ?? null }))
}

const compareCompletion = (current, previous) => ({
    ...current,
    previous: {
        ...previous.target,
        completionRate: previous.summary.completionRate,
        withTarget: previous.summary.withTarget,
        complete: previous.summary.complete,
        aboveThreshold: previous.summary.aboveThreshold,
        notStarted: previous.summary.notStarted,
    },
    byGrade: withPreviousCompletion(current.byGrade, previous.byGrade, (row) => row.grade),
    byGradeGroup: withPreviousCompletion(current.byGradeGroup, previous.byGradeGroup, (row) => row.id),
    byGender: withPreviousCompletion(current.byGender, previous.byGender, (row) => row.gender),
    byPpd: withPreviousCompletion(current.byPpd, previous.byPpd, (row) => row.name),
    byPpk: withPreviousCompletion(current.byPpk, previous.byPpk, ppkKey),
    byCategory: withPreviousCompletion(current.byCategory, previous.byCategory, (row) => `${row.subject}/${row.category}`),
    users: withPreviousCompletion(current.users, previous.users, (row) => row.userId),
})

// Generus tanpa target diletakkan paling akhir di kedua urutan.
const sortCompletionUsers = (users, sort) => [...users].sort((a, b) => {
    if (a.completionRate === null || b.completionRate === null) return (a.completionRate === null) - (b.completionRate === null)
    const diff = sort === 'desc' ? b.completionRate - a.completionRate : a.completionRate - b.completionRate
    return diff || (a.userName ?? '').localeCompare(b.userName ?? '') || a.userId - b.userId
})

// params: { month, year, ppd, ppk, grade (label kelas), sort, page, size }
// Periode & penyelenggara kegiatan tidak berlaku: capaian memakai target bulan month/year.
dashboardService.getCompletionDashboard = async (session, params) => {
    const event = eventConstant.dashboard.completion
    const scope = resolveScope(session, params)
    const target = { month: params.month, year: params.year }
    const previousTarget = previousTargetMonth(target)

    // v3: perbandingan dengan bulan sebelumnya; v4: hasil query diringkas per generus & kategori
    const cacheKey = makeRedisKey('dashboard-completion-v4', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), ...target, grade: params.grade?.join('|'),
    })

    const dashboard = await cached(cacheKey, async () => {
        const scopeFilters = {
            ppd: scope.ppd,
            ppk: scope.ppk,
            ppdIn: scope.ppdIn,
            grades: params.grade?.map((grade) => GRADE_LABELS.indexOf(grade)),
        }
        const [rows, targetMaterials] = await queryDatabase(event, () => Promise.all([
            dashboardCompletionRepository.targetCompletionRows({ ...scopeFilters, periods: [target, previousTarget] }),
            dashboardCompletionRepository.countTargetMaterials(target),
        ]))
        const userRows = rows.filter((row) => row.kind === 'user')
        // generus tanpa target di bulan itu tetap dihitung (completionRate null), seperti kelas tanpa target
        const rowsFor = ({ month, year }) => {
            const period = year * 100 + month
            const own = new Map(userRows.filter((row) => row.period === period).map((row) => [row.userId, row]))
            userRows.forEach((row) => {
                if (!own.has(row.userId)) own.set(row.userId, { ...row, period: null, targeted: 0, completed: 0 })
            })
            return [[...own.values()], rows.filter((row) => row.kind === 'category' && row.period === period)]
        }
        const current = buildCompletionDashboard(...rowsFor(target))
        const previous = { ...buildCompletionDashboard(...rowsFor(previousTarget)), target: previousTarget }
        return { ...compareCompletion(current, previous), targetMaterials, generatedAt: new Date().toISOString() }
    })

    // daftar bulan bertarget sama untuk semua cakupan & filter
    const targetMonths = await targetMonthsCached(event)

    const views = organizationViewsFor(scope)
    const { users, byPpd, byPpk, ...rest } = dashboard
    const sorted = sortCompletionUsers(users, params.sort)
    const from = (params.page - 1) * params.size
    return {
        scope: { level: scope.level, ppd: scope.ppd ?? null, ppk: scope.ppk ?? null, grade: params.grade ?? null },
        target,
        targetMonths,
        ...rest,
        byPpd: views.ppd ? byPpd : null,
        byPpk: views.ppk ? byPpk : null,
        generus: {
            sort: params.sort,
            page: params.page,
            size: params.size,
            total: sorted.length,
            hasNextPage: from + params.size < sorted.length,
            data: sorted.slice(from, from + params.size),
        },
    }
}

const TREND_MONTHS = 12

const targetMonthsCached = (event) => cached(makeRedisKey('dashboard-completion-months-v1', {}), () => queryDatabase(event, async () => (
    (await dashboardCompletionRepository.targetMonths()).map((row) => ({ month: Number(row.month), year: Number(row.year) }))
)))

// Gabungkan baris per bulan × kelas jadi satu ringkasan (rata-rata capaian per generus).
const trendPoint = (rows) => {
    const withTarget = rows.reduce((total, row) => total + row.withTarget, 0)
    const rateSum = rows.reduce((total, row) => total + row.rateSum, 0)
    return {
        withTarget,
        completionRate: withTarget ? round1(rateSum / withTarget) : null,
        complete: rows.reduce((total, row) => total + row.complete, 0),
    }
}

// params: { ppd, ppk, grade (label kelas) }
// Tren capaian: TREND_MONTHS bulan bertarget terakhir sampai bulan berjalan (WIB), lama ke baru.
// Tiap titik = rata-rata capaian per generus terhadap target bulan itu (sama dengan angka ringkasan
// tab Capaian untuk bulan tersebut), plus per jenjang.
dashboardService.getCompletionTrend = async (session, params) => {
    const event = eventConstant.dashboard.completionTrend
    const scope = resolveScope(session, params)
    const [currentYear, currentMonth] = dashboardService.todayWib().split('-').map(Number)
    const until = currentYear * 100 + currentMonth
    const months = (await targetMonthsCached(event))
        .filter(({ month, year }) => year * 100 + month <= until)
        .slice(0, TREND_MONTHS)
        .reverse()

    const cacheKey = makeRedisKey('dashboard-completion-trend-v1', {
        ...scope, ppdIn: scope.ppdIn?.join('|'), grade: params.grade?.join('|'),
        months: months.map(({ month, year }) => year * 100 + month).join('|'),
    })
    return cached(cacheKey, async () => {
        const rows = months.length
            ? await queryDatabase(event, () => dashboardCompletionRepository.completionTrendRows({
                ppd: scope.ppd,
                ppk: scope.ppk,
                ppdIn: scope.ppdIn,
                grades: params.grade?.map((grade) => GRADE_LABELS.indexOf(grade)),
                periods: months,
            }))
            : []
        const trend = months.map(({ month, year }) => {
            const periodRows = rows.filter((row) => row.period === year * 100 + month)
            const byGradeGroup = Object.fromEntries(Object.keys(dashboardElasticsearchRepository.GRADE_GROUPS).map((id) => [
                id,
                trendPoint(periodRows.filter((row) => GRADE_GROUP_OF[GRADE_LABELS[row.grade]] === id)),
            ]))
            return { month, year, ...trendPoint(periodRows), byGradeGroup }
        })
        return {
            scope: { level: scope.level, ppd: scope.ppd ?? null, ppk: scope.ppk ?? null, grade: params.grade ?? null },
            trend,
            generatedAt: new Date().toISOString(),
        }
    })
}

module.exports = dashboardService
