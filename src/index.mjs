// Worker entry point. Copy store.config.example.mjs to store.config.mjs and fill in your store.
import config from '../store.config.mjs';
import { createWorker } from './worker.mjs';

export default createWorker(config);
