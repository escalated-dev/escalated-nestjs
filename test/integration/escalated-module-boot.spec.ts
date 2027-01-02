import { Controller, Get, Module, UseGuards } from '@nestjs/common';
import { TestingModule } from '@nestjs/testing';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerModule,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { getRepositoryToken } from '@nestjs/typeorm';
import { bootEscalatedModule } from './boot-escalated-module';
import { GuestThrottleGuard } from '../../src/guards/guest-throttle.guard';
import { EscalatedSchedulerService } from '../../src/scheduling/escalated-scheduler.service';
import { AutomationService } from '../../src/services/automation.service';
import { Automation } from '../../src/entities/automation.entity';
import { AdminAutomationController } from '../../src/controllers/admin/automation.controller';
import { NewsletterRendererService } from '../../src/services/newsletter/newsletter-renderer.service';
import { NewsletterPermissionService } from '../../src/services/newsletter/newsletter-permission.service';

/**
 * Boots the real EscalatedModule rather than hand-assembling providers, so a
 * service that is injected somewhere but never registered in the module fails
 * here instead of in a host app.
 */
describe('EscalatedModule boot', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('compiles with its default options', async () => {
    moduleRef = await bootEscalatedModule();

    expect(moduleRef.get(EscalatedSchedulerService)).toBeInstanceOf(EscalatedSchedulerService);
  });

  it('registers the automation service, entity and admin controller', async () => {
    moduleRef = await bootEscalatedModule();

    expect(moduleRef.get(AutomationService)).toBeInstanceOf(AutomationService);
    expect(moduleRef.get(getRepositoryToken(Automation))).toBeDefined();
    expect(moduleRef.get(AdminAutomationController)).toBeInstanceOf(AdminAutomationController);
  });

  it('compiles with newsletters enabled', async () => {
    moduleRef = await bootEscalatedModule({ escalated: { enableNewsletters: true } });

    expect(moduleRef.get(NewsletterRendererService)).toBeInstanceOf(NewsletterRendererService);
    expect(moduleRef.get(NewsletterPermissionService)).toBeInstanceOf(NewsletterPermissionService);
  });

  it("leaves the host's own throttler limits and counters alone", async () => {
    class Feature {
      constructor(
        @InjectThrottlerOptions() readonly options: ThrottlerModuleOptions,
        @InjectThrottlerStorage() readonly storage: ThrottlerStorage,
      ) {}
    }
    Reflect.decorate([Module({})], Feature);

    // The second is what this module once registered itself.
    for (const limits of [[{ ttl: 1000, limit: 3 }], [{ ttl: 60000, limit: 100 }]]) {
      moduleRef = await bootEscalatedModule({
        host: { imports: [ThrottlerModule.forRoot(limits), Feature] },
      });
      const feature = moduleRef.get(Feature);
      expect(feature.options).toEqual(limits);
      const guard = moduleRef.get(GuestThrottleGuard, { strict: false });
      expect((guard as any).storage).not.toBe(feature.storage);
      await moduleRef.close();
    }
  });

  it('lets a host use the exported throttle guard without a throttler module', async () => {
    @Controller('host')
    class HostController {
      @Get()
      @UseGuards(GuestThrottleGuard)
      index() {
        return 'ok';
      }
    }

    moduleRef = await bootEscalatedModule({ host: { controllers: [HostController] } });
    expect(moduleRef.get(HostController)).toBeInstanceOf(HostController);
  });
});
