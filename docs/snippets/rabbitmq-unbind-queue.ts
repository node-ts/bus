/**
 * Stops a queue from getting new messages, by unbinding it from every exchange but the one for its own retries. The
 * messages in it stay there. Run it with Node.js 24:
 *
 *   MANAGEMENT_URL=http://user:password@rabbitmq:15672 node unbind-queue.ts <queue> [vhost]
 */
interface Binding {
  source: string
  properties_key: string
}

const [queue, vhost = '/'] = process.argv.slice(2)
if (!queue || !process.env.MANAGEMENT_URL) {
  throw new Error('Pass the queue, and set MANAGEMENT_URL')
}
const url = new URL(process.env.MANAGEMENT_URL)
const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`

const request = async (method: string, ...path: string[]) => {
  const response = await fetch(
    `${url.origin}/api/${path.map(encodeURIComponent).join('/')}`,
    {
      method,
      headers: { authorization: `Basic ${btoa(credentials)}` }
    }
  )
  if (!response.ok) {
    throw new Error(`${method} ${path.join(' ')}: ${response.status}`)
  }
  return response
}

const response = await request('GET', 'queues', vhost, queue, 'bindings')
const bindings = (await response.json()) as Binding[]

for (const { source, properties_key } of bindings) {
  // '' is the default exchange, which every queue is bound to
  if (source !== '' && source !== queue) {
    await request(
      'DELETE',
      'bindings',
      vhost,
      'e',
      source,
      'q',
      queue,
      properties_key
    )
    console.log(`Unbound ${queue} from ${source}`)
  }
}

export {}
