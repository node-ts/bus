import { createBusForProvisioning } from '@node-ts/bus-nestjs'
import { AppModule } from './app.module.js'

/**
 * Builds the application's bus without starting it, for `npm run provision` to create its queues and tables
 */
export default () => createBusForProvisioning(AppModule)
