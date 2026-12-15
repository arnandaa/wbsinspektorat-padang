module.exports = {
    apps: [
        {
            name: 'wbs-inspektorat-padang',
            script: 'server.js',
            instances: 1,
            exec_mode: 'fork',
            env: {
                NODE_ENV: 'production',
                PORT: 8000
            },
            max_memory_restart: '512M',
            merge_logs: true,
            time: true
        }
    ]
};
