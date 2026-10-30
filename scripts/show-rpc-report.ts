import { formatReport } from '../src/report.js'
import { sampleRpcReport } from '../ts-test/src/rpcSample.js'

process.stdout.write(formatReport(sampleRpcReport()))
