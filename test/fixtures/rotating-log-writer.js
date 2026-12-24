// Child process of test/postman-log.test.js: argv = file maxBytes tag count
import { appendRotating } from '../../lib/rotating-log.js'
const [file, maxBytes, tag, count] = process.argv.slice(2)
for (let i = 0; i < Number(count); i++) appendRotating({ file, maxBytes: Number(maxBytes) }, `${tag}-${String(i).padStart(4, '0')} xxxxxxxxxxxx`)
