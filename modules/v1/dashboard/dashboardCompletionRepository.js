const { QueryTypes } = require('sequelize')
const db = require('../../../database/config/postgresql')
const positionTypesConstant = require('../../../constants/positionTypesConstant')

const dashboardCompletionRepository = {}

// Filter cakupan generus (desa/kelompok dari posisi GENERUS aktif, kelas) + CTE "targets" & "generus"
// yang dipakai bersama oleh query capaian.
const baseQuery = (filters) => {
    const conditions = ['u."deletedAt" IS NULL']
    const replacements = {
        periods: filters.periods.map(({ month, year }) => year * 100 + month),
        generus: positionTypesConstant.GENERUS,
    }
    if (filters.ppd) {
        conditions.push('oa."name" = :ppd')
        replacements.ppd = filters.ppd
    }
    if (filters.ppdIn?.length) {
        conditions.push('oa."name" IN (:ppdIn)')
        replacements.ppdIn = filters.ppdIn
    }
    if (filters.ppk) {
        conditions.push('o."name" = :ppk')
        replacements.ppk = filters.ppk
    }
    if (filters.grades?.length) {
        conditions.push('s."grade" IN (:grades)')
        replacements.grades = filters.grades
    }

    const ctes = `
        targets AS (
            SELECT mt."year" * 100 + mt."month" "period", mt."materialId", mt."grades", m."subject", m."category"
            FROM "materialTargets" mt
            JOIN materials m ON m.id = mt."materialId"
            WHERE mt."deletedAt" IS NULL
              AND m."deletedAt" IS NULL
              AND mt."materialId" IS NOT NULL
              AND mt."year" * 100 + mt."month" IN (:periods)
        ),
        generus AS (
            SELECT u.id "userId", u."name", s."grade", o."name" "ppk", oa."name" "ppd",
                CASE u.sex WHEN 1 THEN 'L' WHEN 0 THEN 'P' END "gender"
            FROM users u
            JOIN students s ON s."userId" = u.id
            JOIN LATERAL (
                SELECT pos."organizationId", pos."ancestorOrgId"
                FROM "usersPositions" up
                JOIN positions pos ON up."positionId" = pos.id
                WHERE up."userId" = u.id AND up."deletedAt" IS NULL AND pos."type" = :generus
                ORDER BY up."isMain" DESC NULLS LAST, up."createdAt" DESC NULLS LAST
                LIMIT 1
            ) gp ON TRUE
            LEFT JOIN organizations o ON gp."organizationId" = o.id
            LEFT JOIN organizations oa ON gp."ancestorOrgId" = oa.id
            WHERE ${conditions.join(' AND ')}
        )`
    return { ctes, replacements }
}

// Capaian target materi bulanan. Target generus = materi di "materialTargets" bulan/tahun itu yang daftar
// kelasnya memuat kelas generus (students.grade). Tercapai = materi target yang sudah dicentang
// (usersCompletions), kapan pun dicentang. Desa/kelompok diambil dari posisi GENERUS aktif saat ini
// (sama seperti data kehadiran).
//
// Beberapa bulan sekaligus (mis. bulan ini & bulan sebelumnya) dalam satu query, supaya data generus
// dan centang materi hanya dibaca sekali. "period" = tahun*100+bulan.
//
// Hasil sudah diringkas di database supaya baris yang dikirim sedikit (pengiriman per baris mahal):
// - kind 'user': satu baris per generus × bulan (targeted, completed); generus yang kelasnya tidak punya
//   target di bulan mana pun muncul sekali dengan period null.
// - kind 'category': satu baris per bulan × kategori materi: generus (yang punya target di kategori itu),
//   targeted (jumlah target semua generus itu), rateSum (jumlah persentase capaian tiap generus).
//
// filters: { periods: [{ month, year }], ppd, ppk, ppdIn (array nama desa), grades (array angka kelas) }
dashboardCompletionRepository.targetCompletionRows = async (filters) => {
    const { ctes, replacements } = baseQuery(filters)
    return db.query(`
        WITH ${ctes},
        "targetCounts" AS (
            SELECT t."period", g."grade", t."subject", t."category", COUNT(*)::int "targeted"
            FROM (SELECT DISTINCT "grade" FROM generus) g
            JOIN targets t ON g."grade" = ANY(t."grades")
            GROUP BY t."period", g."grade", t."subject", t."category"
        ),
        -- Sama dengan completionTrendRows: centang dikelompokkan per daftar bulan target dulu, baru
        -- dipecah per bulan, supaya tiap centang tidak digandakan ke setiap bulan bertarget.
        -- subject/category melekat pada materi, jadi ikut di kunci kelompok.
        "targetSets" AS (
            SELECT t."materialId", g."grade", t."subject", t."category", ARRAY_AGG(t."period" ORDER BY t."period") "periods"
            FROM targets t
            JOIN (SELECT DISTINCT "grade" FROM generus) g ON g."grade" = ANY(t."grades")
            GROUP BY t."materialId", g."grade", t."subject", t."category"
        ),
        "completedSets" AS (
            SELECT g."userId", ts."subject", ts."category", ts."periods", COUNT(*)::int "completed"
            FROM generus g
            JOIN "usersCompletions" uc ON uc."userId" = g."userId"
            JOIN "targetSets" ts ON ts."materialId" = uc."materialId" AND ts."grade" = g."grade"
            GROUP BY g."userId", ts."subject", ts."category", ts."periods"
        ),
        completed AS (
            SELECT p."period", cs."userId", cs."subject", cs."category", SUM(cs."completed")::int "completed"
            FROM "completedSets" cs
            CROSS JOIN LATERAL UNNEST(cs."periods") p("period")
            GROUP BY p."period", cs."userId", cs."subject", cs."category"
        ),
        "userCategories" AS (
            SELECT g."userId", tc."period", tc."subject", tc."category", tc."targeted", COALESCE(c."completed", 0) "completed"
            FROM generus g
            JOIN "targetCounts" tc ON tc."grade" = g."grade"
            LEFT JOIN completed c ON c."userId" = g."userId" AND c."period" = tc."period"
                AND c."subject" = tc."subject" AND c."category" = tc."category"
        ),
        "userPeriods" AS (
            SELECT "userId", "period", SUM("targeted")::int "targeted", SUM("completed")::int "completed"
            FROM "userCategories"
            GROUP BY "userId", "period"
        )
        SELECT 'user' "kind", g."userId", g."name", g."grade", g."ppk", g."ppd", g."gender",
            up."period", NULL "subject", NULL "category",
            COALESCE(up."targeted", 0) "targeted", COALESCE(up."completed", 0) "completed",
            NULL::int "generus", NULL::float "rateSum"
        FROM generus g
        LEFT JOIN "userPeriods" up ON up."userId" = g."userId"
        UNION ALL
        SELECT 'category', NULL, NULL, NULL, NULL, NULL, NULL,
            "period", "subject", "category",
            SUM("targeted")::int, NULL,
            COUNT(*)::int, SUM("completed" * 100.0 / "targeted")::float
        FROM "userCategories"
        GROUP BY "period", "subject", "category"
    `, {
        replacements,
        type: QueryTypes.SELECT,
    })
}

// Capaian per bulan untuk grafik tren: sudah diringkas di database per bulan × kelas
// (jumlah generus bertarget, jumlah capaian per generus, jumlah yang tuntas), supaya yang dikirim
// hanya puluhan baris. Capaian per generus dibulatkan 1 desimal seperti di targetCompletionRows/service,
// jadi rata-ratanya sama dengan angka ringkasan tab Capaian.
// filters: sama dengan targetCompletionRows.
dashboardCompletionRepository.completionTrendRows = async (filters) => {
    const { ctes, replacements } = baseQuery(filters)
    return db.query(`
        WITH ${ctes},
        "targetCounts" AS (
            SELECT t."period", g."grade", COUNT(*)::int "targeted"
            FROM (SELECT DISTINCT "grade" FROM generus) g
            JOIN targets t ON g."grade" = ANY(t."grades")
            GROUP BY t."period", g."grade"
        ),
        -- Materi × kelas → daftar bulan yang menargetkannya. Target hampir sama tiap bulan, jadi centang
        -- dikelompokkan per daftar bulan dulu baru dipecah per bulan (tidak menggandakan tiap centang
        -- ke setiap bulan, yang bisa jutaan baris).
        "targetSets" AS (
            SELECT t."materialId", g."grade", ARRAY_AGG(t."period" ORDER BY t."period") "periods"
            FROM targets t
            JOIN (SELECT DISTINCT "grade" FROM generus) g ON g."grade" = ANY(t."grades")
            GROUP BY t."materialId", g."grade"
        ),
        "completedSets" AS (
            SELECT g."userId", ts."periods", COUNT(*)::int "completed"
            FROM generus g
            JOIN "usersCompletions" uc ON uc."userId" = g."userId"
            JOIN "targetSets" ts ON ts."materialId" = uc."materialId" AND ts."grade" = g."grade"
            GROUP BY g."userId", ts."periods"
        ),
        completed AS (
            SELECT p."period", cs."userId", SUM(cs."completed")::int "completed"
            FROM "completedSets" cs
            CROSS JOIN LATERAL UNNEST(cs."periods") p("period")
            GROUP BY p."period", cs."userId"
        ),
        "userRates" AS (
            SELECT tc."period", g."grade", tc."targeted", COALESCE(c."completed", 0) "completed",
                ROUND(COALESCE(c."completed", 0) * 100.0 / tc."targeted", 1) "rate"
            FROM generus g
            JOIN "targetCounts" tc ON tc."grade" = g."grade"
            LEFT JOIN completed c ON c."userId" = g."userId" AND c."period" = tc."period"
        )
        SELECT "period", "grade",
            COUNT(*)::int "withTarget",
            SUM("rate")::float "rateSum",
            COUNT(*) FILTER (WHERE "completed" >= "targeted")::int "complete"
        FROM "userRates"
        GROUP BY "period", "grade"
    `, {
        replacements,
        type: QueryTypes.SELECT,
    })
}

// Jumlah materi yang ditargetkan bulan itu (unik), untuk keterangan.
dashboardCompletionRepository.countTargetMaterials = async ({ month, year }) => {
    const [row] = await db.query(`
        SELECT COUNT(DISTINCT mt."materialId")::int "count"
        FROM "materialTargets" mt
        JOIN materials m ON m.id = mt."materialId"
        WHERE mt."deletedAt" IS NULL AND m."deletedAt" IS NULL
          AND mt."month" = :month AND mt."year" = :year
    `, {
        replacements: { month, year },
        type: QueryTypes.SELECT,
    })
    return row?.count ?? 0
}

// Bulan/tahun yang punya target materi, terbaru dulu (untuk pilihan bulan di dashboard).
dashboardCompletionRepository.targetMonths = async () => db.query(`
    SELECT DISTINCT mt."year", mt."month"
    FROM "materialTargets" mt
    JOIN materials m ON m.id = mt."materialId"
    WHERE mt."deletedAt" IS NULL AND m."deletedAt" IS NULL
    ORDER BY mt."year" DESC, mt."month" DESC
`, {
    type: QueryTypes.SELECT,
})

module.exports = dashboardCompletionRepository
