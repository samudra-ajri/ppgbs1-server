const { QueryTypes } = require('sequelize')
const db = require('../../../database/config/postgresql')
const organizationLevelsConstant = require('../../../constants/organizationLevelsConstant')

const dashboardOrganizationRepository = {}

// Semua desa (PPD) & kelompok (PPK) aktif beserta nama desanya (untuk PPD = namanya sendiri).
// Dipakai untuk menampilkan desa/kelompok yang belum mengadakan kegiatan.
dashboardOrganizationRepository.findPpdPpk = async () => db.query(`
    SELECT o."name", o."level",
        CASE WHEN o."level" = :ppd THEN o."name" ELSE (
            SELECT a."name"
            FROM "organizationHierarchies" h
            JOIN organizations a ON a.id = h."ancestorId"
            WHERE h."descendantId" = o.id AND a."level" = :ppd AND a."deletedAt" IS NULL
            LIMIT 1
        ) END "ppd"
    FROM organizations o
    WHERE o."deletedAt" IS NULL AND o."level" IN (:ppd, :ppk)
    ORDER BY o."name"
`, {
    replacements: { ppd: organizationLevelsConstant.ppd, ppk: organizationLevelsConstant.ppk },
    type: QueryTypes.SELECT,
})

module.exports = dashboardOrganizationRepository
