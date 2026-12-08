import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type Type,
} from '@nestjs/common';

import type { Role } from '../config/config.js';
import { EventsModule } from '../events/events.module.js';

/**
 * Logs when a role starts and stops. The real work arrives later: /v1 routes in
 * M1 (api), relay, scheduler and sweeper loops in M1–M3 (dispatcher), and
 * delivery execution in M3 (worker). Until then each role module holds only
 * this marker, which is also how tests check that a role is mounted.
 */
abstract class RoleLifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown {
  protected abstract readonly role: Role;
  private readonly logger = new Logger('Roles');

  onApplicationBootstrap(): void {
    this.logger.log({ role: this.role }, `${this.role} role started`);
  }

  beforeApplicationShutdown(): void {
    this.logger.log({ role: this.role }, `${this.role} role stopping`);
  }
}

@Injectable()
export class ApiRole extends RoleLifecycle {
  protected readonly role = 'api';
}

@Injectable()
export class DispatcherRole extends RoleLifecycle {
  protected readonly role = 'dispatcher';
}

@Injectable()
export class WorkerRole extends RoleLifecycle {
  protected readonly role = 'worker';
}

@Module({ imports: [EventsModule], providers: [ApiRole] })
export class ApiModule {}

@Module({ providers: [DispatcherRole] })
export class DispatcherModule {}

@Module({ providers: [WorkerRole] })
export class WorkerModule {}

const MODULE_FOR_ROLE: Readonly<Record<Role, Type>> = {
  api: ApiModule,
  dispatcher: DispatcherModule,
  worker: WorkerModule,
};

export const ROLE_MARKERS: Readonly<Record<Role, Type<RoleLifecycle>>> = {
  api: ApiRole,
  dispatcher: DispatcherRole,
  worker: WorkerRole,
};

export function modulesForRoles(roles: readonly Role[]): Type[] {
  return roles.map((role) => MODULE_FOR_ROLE[role]);
}
