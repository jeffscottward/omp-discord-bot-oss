#!/usr/bin/env bun
/**
 * The numbers of the record-only routing trial (card ask-routing-fewer-dev-questions). Run it on the rig, read only:
 *   bun scripts/routing-trial-report.ts [state folder]
 * It exits 3 while the trial has less than 3 days of rows, and 4 when no row was written for more than a day.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { longestGap, readTrial, TRIAL_GAP_MS, TRIAL_MS, trialReport } from "../src/ask/routing-trial.ts";

const rows = readTrial(process.argv[2] ?? join(homedir(), ".local/share/omp-discord-bot"));
console.log(trialReport(rows, Date.now(), "1450000000033554432"));
if (!rows.length || Date.now() - Math.min(...rows.map((r) => r.at)) < TRIAL_MS) process.exit(3);
if (longestGap(rows, Date.now()) > TRIAL_GAP_MS) process.exit(4);
