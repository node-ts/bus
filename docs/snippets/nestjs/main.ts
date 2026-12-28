import { NestFactory } from '@nestjs/core'
import { AppModule } from './app-module.js'

const app = await NestFactory.create(AppModule)
// Without it, a SIGTERM ends the process without stopping the bus, so the messages it's handling are retried
app.enableShutdownHooks()
await app.listen(3000)
