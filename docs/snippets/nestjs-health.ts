// #region controller
import { Controller, Get } from '@nestjs/common'
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService
} from '@nestjs/terminus'
import { BusInstance } from '@node-ts/bus-core'

// Its module imports TerminusModule
@Controller('health')
export class HealthController {
  constructor(
    private readonly bus: BusInstance,
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService
  ) {}

  @Get('live')
  @HealthCheck()
  live() {
    return this.check(this.bus.health().live)
  }

  @Get('ready')
  @HealthCheck()
  ready() {
    return this.check(this.bus.health().ready)
  }

  private check(isHealthy: boolean) {
    const indicator = this.indicators.check('bus')
    return this.health.check([
      () => (isHealthy ? indicator.up() : indicator.down())
    ])
  }
}
// #endregion controller
