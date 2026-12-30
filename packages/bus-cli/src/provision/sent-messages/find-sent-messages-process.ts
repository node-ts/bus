// The process that `findSentMessagesInProcess` starts. It answers one request.
import { writeFileSync } from 'node:fs'
import { findSentMessages, SentMessagesRequest } from './find-sent-messages'

try {
  // Where memory runs out, Linux stops this process rather than the one that provisions
  writeFileSync('/proc/self/oom_score_adj', '1000')
} catch {
  // Not Linux, or not allowed
}

process.once('message', (request: SentMessagesRequest) =>
  process.send!(findSentMessages(request))
)
// Once the command has the answer, or has stopped itself. Exiting any earlier could lose it.
process.once('disconnect', () => process.exit())
