import dotenv from 'dotenv';

// Load .env as the very first action so every module that reads process.env at
// import time (e.g. the logger's LOG_LEVEL) observes real values. Railway and
// most platforms inject env vars directly, in which case this is a no-op.
dotenv.config();
