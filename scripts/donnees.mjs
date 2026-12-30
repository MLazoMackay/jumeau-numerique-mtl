// Récupère les données publiées (branche « donnees ») dans public/data : npm run donnees
import { execSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'

const run = (c) => execSync(c, { stdio: 'inherit' })
mkdirSync('public/data', { recursive: true })
run('git fetch --depth 1 origin donnees')
run('git archive --format=tar -o donnees.tmp FETCH_HEAD')
run('tar -xf donnees.tmp -C public/data')
