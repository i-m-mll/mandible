#!/usr/bin/env bun
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { obtainWindowShell } from './window-shell-source.mjs';

obtainWindowShell(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
