const asyncHandler = require('express-async-handler')
const dashboardService = require('./dashboardService')
const eventConstant = require('../../../constants/eventConstant')
const loggerStatusConstant = require('../../../constants/loggerStatusConstant')
const { logger } = require('../../../utils/loggerUtils')
const { throwError } = require('../../../utils/errorUtils')
const { isValidDate } = require('../../../utils/stringUtils')

const dashboardController = {}

const DEFAULT_RANGE_DAYS = 30
const MAX_RANGE_DAYS = 366 * 3
const MAX_DAILY_RANGE_DAYS = 92
const INTERVALS = ['day', 'week', 'month']
const SORTS = ['asc', 'desc']
const EVENT_LEVELS = ['PPG', 'PPD', 'PPK']
const EVENT_SORTS = ['latest', 'asc', 'desc']
const GRADES = ['Paud/TK', 'CR1', 'CR2', 'CR3', 'CR4', 'CR5', 'CR6', 'PR1', 'PR2', 'PR3', 'RM1', 'RM2', 'RM3', 'PN1', 'PN2', 'PN3', 'PN4']

const optionalText = (value) => {
    if (value === undefined || value === null) return undefined
    const text = String(value).trim()
    return text ? text.slice(0, 100) : undefined
}

const parseIntInRange = (value, fallback, min, max, message) => {
    if (value === undefined || value === '') return fallback
    const number = Number(value)
    if (!Number.isInteger(number) || number < min || number > max) throwError(message, 400)
    return number
}

// grade boleh lebih dari satu, dipisah koma: grade=CR1,CR2. Diurutkan supaya kunci cache stabil.
const parseGrades = (query, invalid) => {
    const grades = [...new Set((optionalText(query.grade) ?? '').split(',').map((item) => item.trim()).filter(Boolean))]
    if (grades.some((item) => !GRADES.includes(item))) throwError(invalid, 400)
    return grades.length ? grades.sort((a, b) => GRADES.indexOf(a) - GRADES.indexOf(b)) : undefined
}

// Default: 30 hari terakhir sampai hari ini (WIB).
const parseCommonQuery = (query, event) => {
    const invalid = event.message.failed.invalidData
    const endDate = query.endDate || dashboardService.todayWib()
    const startDate = query.startDate || dashboardService.addDays(endDate, -(DEFAULT_RANGE_DAYS - 1))

    if (!isValidDate(startDate) || !isValidDate(endDate) || Number.isNaN(Date.parse(startDate)) || Number.isNaN(Date.parse(endDate))) {
        throwError(event.message.failed.invalidDate, 400)
    }
    const days = dashboardService.daysBetween(startDate, endDate)
    if (days < 1 || days > MAX_RANGE_DAYS) throwError(event.message.failed.invalidDate, 400)

    const grade = parseGrades(query, invalid)

    // Tingkat penyelenggara kegiatan, boleh lebih dari satu: eventLevel=PPD,PPK.
    const eventLevels = [...new Set((optionalText(query.eventLevel) ?? '').split(',').map((item) => item.trim().toUpperCase()).filter(Boolean))]
    if (eventLevels.some((item) => !EVENT_LEVELS.includes(item))) throwError(invalid, 400)
    const eventLevel = eventLevels.length ? eventLevels.sort((a, b) => EVENT_LEVELS.indexOf(a) - EVENT_LEVELS.indexOf(b)) : undefined

    return {
        startDate,
        endDate,
        days,
        eventLevel,
        ppd: optionalText(query.ppd),
        ppk: optionalText(query.ppk),
        grade,
    }
}

// @desc    executive presence dashboard (summary, trend, ranking per organization, grade, gender)
// @route   GET /dashboards/presences?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD&ppd=&ppk=&grade=CR1,CR2&eventLevel=PPD,PPK&interval=day|week|month
// @access  Protect, Admin (including viewer)
dashboardController.presence = asyncHandler(async (req, res) => {
    const event = eventConstant.dashboard.presence
    req.event = event.event

    const params = parseCommonQuery(req.query, event)
    const interval = optionalText(req.query.interval)
    if (interval && !INTERVALS.includes(interval)) throwError(event.message.failed.invalidData, 400)
    if (interval === 'day' && params.days > MAX_DAILY_RANGE_DAYS) throwError(event.message.failed.invalidData, 400)
    params.interval = interval

    const data = await dashboardService.getPresenceDashboard(req.auth.data, params)
    res.json({ data })
    logger({ req, status: loggerStatusConstant.SUCCESS })
})

// @desc    all generus in scope with their attendance rate, sorted by rate, paginated
// @route   GET /dashboards/presences/generus?startDate=&endDate=&ppd=&ppk=&grade=CR1,CR2&eventLevel=PPD,PPK&sort=asc|desc&page=1&size=20
// @access  Protect, Admin (including viewer)
dashboardController.presenceGenerus = asyncHandler(async (req, res) => {
    const event = eventConstant.dashboard.presenceGenerus
    req.event = event.event
    const invalid = event.message.failed.invalidData

    const params = parseCommonQuery(req.query, event)
    const sort = optionalText(req.query.sort) ?? 'asc'
    if (!SORTS.includes(sort)) throwError(invalid, 400)
    params.sort = sort
    params.page = parseIntInRange(req.query.page, 1, 1, 10000, invalid)
    params.size = parseIntInRange(req.query.size, 20, 1, 100, invalid)

    const data = await dashboardService.getPresenceGenerus(req.auth.data, params)
    res.json({ data })
    logger({ req, status: loggerStatusConstant.SUCCESS })
})

// @desc    events in the period with attendance of generus in scope, paginated
// @route   GET /dashboards/presences/events?startDate=&endDate=&ppd=&ppk=&grade=CR1,CR2&eventLevel=PPD,PPK&organizer=&sort=latest|asc|desc&page=1&size=20
// @access  Protect, Admin (including viewer)
dashboardController.presenceEvents = asyncHandler(async (req, res) => {
    const event = eventConstant.dashboard.presenceEvents
    req.event = event.event
    const invalid = event.message.failed.invalidData

    const params = parseCommonQuery(req.query, event)
    const sort = optionalText(req.query.sort) ?? 'latest'
    if (!EVENT_SORTS.includes(sort)) throwError(invalid, 400)
    params.sort = sort
    params.page = parseIntInRange(req.query.page, 1, 1, 10000, invalid)
    params.size = parseIntInRange(req.query.size, 20, 1, 100, invalid)
    // nama organisasi penyelenggara: hanya menyaring daftar kegiatan (rekap per tingkat/penyelenggara tetap utuh)
    params.organizer = optionalText(req.query.organizer)

    const data = await dashboardService.getPresenceEvents(req.auth.data, params)
    res.json({ data })
    logger({ req, status: loggerStatusConstant.SUCCESS })
})

// @desc    monthly material target completion of generus in scope (per grade, category, organization), generus paginated
// @route   GET /dashboards/completions?month=1-12&year=&ppd=&ppk=&grade=CR1,CR2&sort=asc|desc&page=1&size=20
// @access  Protect, Admin (including viewer)
dashboardController.completion = asyncHandler(async (req, res) => {
    const event = eventConstant.dashboard.completion
    req.event = event.event
    const invalid = event.message.failed.invalidData

    // default: bulan berjalan (WIB)
    const [currentYear, currentMonth] = dashboardService.todayWib().split('-').map(Number)
    const sort = optionalText(req.query.sort) ?? 'asc'
    if (!SORTS.includes(sort)) throwError(invalid, 400)
    const params = {
        month: parseIntInRange(req.query.month, currentMonth, 1, 12, invalid),
        year: parseIntInRange(req.query.year, currentYear, 2000, 2100, invalid),
        ppd: optionalText(req.query.ppd),
        ppk: optionalText(req.query.ppk),
        grade: parseGrades(req.query, invalid),
        sort,
        page: parseIntInRange(req.query.page, 1, 1, 10000, invalid),
        size: parseIntInRange(req.query.size, 20, 1, 100, invalid),
    }

    const data = await dashboardService.getCompletionDashboard(req.auth.data, params)
    res.json({ data })
    logger({ req, status: loggerStatusConstant.SUCCESS })
})

// @desc    monthly material target completion trend (last 12 target months up to the current month), overall & per grade group
// @route   GET /dashboards/completions/trend?ppd=&ppk=&grade=CR1,CR2
// @access  Protect, Admin (including viewer)
dashboardController.completionTrend = asyncHandler(async (req, res) => {
    const event = eventConstant.dashboard.completionTrend
    req.event = event.event
    const params = {
        ppd: optionalText(req.query.ppd),
        ppk: optionalText(req.query.ppk),
        grade: parseGrades(req.query, event.message.failed.invalidData),
    }

    const data = await dashboardService.getCompletionTrend(req.auth.data, params)
    res.json({ data })
    logger({ req, status: loggerStatusConstant.SUCCESS })
})

module.exports = dashboardController
