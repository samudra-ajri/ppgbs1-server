const logger = require('../pkg/logger')

const elasticsearchUtils = {}

// Sinkronisasi ke Elasticsearch tidak boleh memblokir atau menggagalkan request API,
// tapi kegagalannya harus tercatat supaya bisa diperbaiki lewat script reindex.
elasticsearchUtils.runInBackground = (operation, task) => {
    Promise.resolve()
        .then(task)
        .catch((error) => {
            logger.error({
                event: 'elasticsearch-sync',
                status: 'FAILED',
                operation,
                message: error.message,
            })
        })
}

module.exports = elasticsearchUtils
