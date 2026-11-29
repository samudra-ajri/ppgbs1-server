const ExcelJS = require('exceljs')
const eventConstant = require('../../../constants/eventConstant')
const positionTypesConstant = require('../../../constants/positionTypesConstant')
const { throwError } = require('../../../utils/errorUtils')
const presenceRepository = require('./presenceRepository')
const presenceStatusConstant = require('../../../constants/presenceStatusConstant')
const presenceElasticsearchRepository = require('./presenceElasticsearchRepository')
const { runInBackground } = require('../../../utils/elasticsearchUtils')

const presenceService = {}

presenceService.create = async (payload) => {
    const event = eventConstant.presence.create
    const { session, eventId, status, passcode, userId } = payload
    const isCreatedByAdmin = userId ? true : false
    const foundUserId = isCreatedByAdmin ? userId : session.id

    if (isCreatedByAdmin && session.position.type === positionTypesConstant.GENERUS) {
        throwError(event.message.failed.unauthorized, 403)
    }

    const foundEventDetail = await presenceRepository.findEvent(eventId)
    if (!foundEventDetail) throwError(event.message.failed.eventNotFound, 404)
    if (!isCreatedByAdmin && (foundEventDetail.passcode) && foundEventDetail.passcode !== passcode) throwError(event.message.failed.wrongAccessCode, 403)

    const presence = await presenceRepository.findPresence(foundUserId, eventId)
    if (presence?.status === presenceStatusConstant.HADIR) throwError(event.message.failed.alreadyExists, 403)

    const data = {
        userId: foundUserId,
        eventId,
        status,
        createdBy: session.id,
        eventGroupId: foundEventDetail.groupId,
    }
    await presenceRepository.insertPresence(data)
    syncOlapPresence(eventId, foundUserId, foundEventDetail.groupId)
}

const countPresenceGroupEvent = async (userId, eventGroupId) => {
    if (!eventGroupId) return 0
    const presenceGroup = await presenceRepository.findPresenceGroup(userId, eventGroupId)
    return presenceGroup?.length ?? 0
}

// Dokumen ditulis ulang utuh dari Postgres (bukan di-patch sebagian) supaya
// isi Elasticsearch selalu sama dengan sumber datanya.
const syncOlapPresence = (eventId, userId, eventGroupId) => {
    if (!presenceElasticsearchRepository.isEnabled()) return
    runInBackground('presence-upsert', async () => {
        const [document] = await presenceRepository.findOlapDocuments({ eventId, userId, limit: 1 })
        await presenceElasticsearchRepository.upsert(document)
        if (document && eventGroupId) {
            await presenceElasticsearchRepository.updateGroupTotal(userId, eventGroupId, document.totalPresenceGroupEvent)
        }
    })
}

const syncOlapPresenceDeletion = (eventId, userId, eventGroupId) => {
    if (!presenceElasticsearchRepository.isEnabled()) return
    runInBackground('presence-delete', async () => {
        await presenceElasticsearchRepository.deleteOne(eventId, userId)
        if (eventGroupId) {
            const total = await countPresenceGroupEvent(userId, eventGroupId)
            await presenceElasticsearchRepository.updateGroupTotal(userId, eventGroupId, total)
        }
    })
}

presenceService.getPresences = async (filters, page, pageSize) => {
    const event = await presenceRepository.findEvent(filters.eventId)
    if (event.isGroupHead) {
        const groupEevents = await presenceRepository.findGroupEvents(event.id)
        filters.eventIds = groupEevents.map(item => Number(item.id))
        return { data, total } = await presenceRepository.findAll(filters, page, pageSize)
    }
    return { data, total } = await presenceRepository.findAll(filters, page, pageSize)
}

presenceService.getPresence = async (userId, eventId) => {
    const event = eventConstant.presence.detail
    const presence = await presenceRepository.findOneiWithUser(userId, eventId)
    if (!presence) throwError(event.message.failed.notFound, 404)
    return presence
}

presenceService.delete = async (session, eventId, userId) => {
    if (userId) {
        // delete by admin logic
        const event = eventConstant.presence.delete
        const presence = await presenceRepository.findPresence(userId, eventId)
        if (session.position.type !== positionTypesConstant.ADMIN && session.id !== Number(presence.createdBy)) throwError(event.message.failed.unauthorized, 403)
        await presenceRepository.deletePresence(eventId, userId)
        syncOlapPresenceDeletion(eventId, userId, presence.groupId)
    } else {
        // delete by session logic
        const presence = await presenceRepository.findPresence(session.id, eventId)
        await presenceRepository.deletePresence(eventId, session.id)
        syncOlapPresenceDeletion(eventId, session.id, presence?.groupId)
    }

}

presenceService.findEvent = async (eventId) => {
    const event = eventConstant.presence.download
    const foundEventDetail = await presenceRepository.findEvent(eventId)
    if (!foundEventDetail) throwError(event.message.failed.eventNotFound, 404)
    return foundEventDetail
}

presenceService.exportDataAsExcel = async (res, filters) => {
    const event = eventConstant.presence.download

    try {
        const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
            stream: res,
        })
        const worksheet = workbook.addWorksheet('presensi')
        worksheet.columns = [
            { header: 'Timestamp (WIB)', key: 'createdAt', width: 20 },
            { header: 'Status', key: 'status', width: 20 },
            { header: 'Nama', key: 'userName', width: 30 },
            { header: 'L/P', key: 'userSex', width: 5 },
            { header: 'PPD', key: 'ancestorOrgName', width: 25 },
            { header: 'PPK', key: 'organizationName', width: 25 },
            { header: 'Kelas', key: 'grade', width: 10 },
        ]

        const dataStream = await presenceRepository.queryStream(filters)
        for await (const row of dataStream) {
            row.createdAt = row.createdAt.toLocaleString('id-ID', excelDateTimeOptions)
            worksheet.addRow(row).commit()
        }

        await workbook.commit()
    } catch (error) {
        throwError(event.message.failed.errorGenerating, 500)
    }
}

presenceService.update = async (data) => {
    const event = eventConstant.presence.update
    const { eventId, userId } = data
    const presence = await presenceRepository.findPresence(userId, eventId)
    if (!presence) throwError(event.message.failed.notFound, 404)
    await presenceRepository.update(data)
    syncOlapPresence(eventId, userId, presence.groupId)
}

const excelDateTimeOptions = {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Jakarta',
}

module.exports = presenceService
