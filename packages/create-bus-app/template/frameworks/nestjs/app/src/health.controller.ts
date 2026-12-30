import { Controller, Get, ServiceUnavailableException } from '@nestjs/common'
import { BusInstance } from '@node-ts/bus-core'

// For the probes of Kubernetes and others. Neither fails when the broker or database is down, since a restart wouldn't
// help. Alert on `bus.health().status` for that.
@Controller('health')
export class HealthController {
  constructor(private readonly bus: BusInstance) {}

  // Whether to keep this process
  @Get('live')
  live() {
    this.check(this.bus.health().live)
  }

  // Whether it handles messages, so that a rollout can go on
  @Get('ready')
  ready() {
    this.check(this.bus.health().ready)
  }

  private check(isHealthy: boolean) {
    if (!isHealthy) {
      throw new ServiceUnavailableException()
    }
  }
}
