const express = require('express')
const config = require('../config')
const { protect, adminOrViewer } = require('../middlewares/authMiddleware')
const dashboardController = require(`../modules/${config.APP_VERSION}/dashboard/dashboardController`)

const router = express.Router()

router.route('/presences')
    .get(protect, adminOrViewer, dashboardController.presence)
router.route('/presences/generus')
    .get(protect, adminOrViewer, dashboardController.presenceGenerus)
router.route('/presences/events')
    .get(protect, adminOrViewer, dashboardController.presenceEvents)
router.route('/completions')
    .get(protect, adminOrViewer, dashboardController.completion)
router.route('/completions/trend')
    .get(protect, adminOrViewer, dashboardController.completionTrend)

module.exports = router
