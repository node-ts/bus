import { NestFactory } from '@nestjs/core'
import { AppModule } from './app.module.js'

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    // Add 'debug' to see what the bus does with each message
    logger: ['fatal', 'error', 'warn', 'log']
  })
  // On Ctrl+C or a SIGTERM, finishes the messages it's handling, then exits with 0
  app.enableShutdownHooks([], { useProcessExit: true })
  await app.listen(process.env.PORT ?? 3000)
}
await bootstrap()
