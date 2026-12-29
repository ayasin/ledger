#!/usr/bin/env node
import * as dotenv from 'dotenv';
import { getDb, closeDb } from '../src/lib/server/db/index.ts';
import { runMigrations } from '../src/lib/server/db/migrations.ts';

dotenv.config();

try {
	const db = getDb();
	const applied = runMigrations(db);
	if (applied.length === 0) {
		console.log('No pending migrations.');
	} else {
		console.log(`Applied migrations: ${applied.join(', ')}`);
	}
} finally {
	closeDb();
}
