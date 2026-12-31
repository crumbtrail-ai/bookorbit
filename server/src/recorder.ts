import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as pg from 'pg';

import type { RequestUser } from './common/types/request-user';
import { DB } from './db';
import * as schema from './db/schema';
import { AuthService } from './modules/auth/auth.service';

type Hook = (request: unknown, reply: unknown, done: () => void) => void;
interface IdentityPiece {
  database(query: (text: string) => Promise<unknown>): void;
  identity(options: { find: (id: string) => Promise<RequestUser | null>; signIn: (request: { user?: RequestUser }, user: RequestUser) => void }): Hook;
}

// Plain JavaScript of the recorder, beside dist/ in the image and beside src/ here.
/* eslint-disable @typescript-eslint/no-require-imports */
const { database, identity } = require('../crumbtrail/crumbtrail-identity') as IdentityPiece;
const { listen, tracing } = require('../crumbtrail/crumbtrail-tracing') as { listen(parts: { pg: unknown }): void; tracing(): Hook };
/* eslint-enable @typescript-eslint/no-require-imports */

/** Before the first connection is made: each save then names the request it belongs to. */
listen({ pg });

/** Tells the recorder who is signed in. Running a request as somebody else is possible on a private copy only, see crumbtrail-identity.js. */
export function connectRecorder(app: NestFastifyApplication): void {
  const db = app.get<NodePgDatabase<typeof schema>>(DB);
  const auth = app.get(AuthService, { strict: false });
  database((text) => db.execute(sql.raw(text)));

  const find = async (id: string): Promise<RequestUser | null> => {
    const user = await auth.findActingUser(Number(id));
    if (!user) return null;
    const { authSessions } = schema;
    const [session] = await db
      .select({ id: authSessions.id, method: authSessions.authenticationMethod, deviceLabel: authSessions.deviceLabel })
      .from(authSessions)
      .where(and(eq(authSessions.userId, user.id), eq(authSessions.tokenVersion, user.tokenVersion), isNull(authSessions.revokedAt)))
      .orderBy(desc(authSessions.id))
      .limit(1);
    if (!session) return user;
    return {
      ...user,
      authenticationMethod: session.method as RequestUser['authenticationMethod'],
      sessionId: session.id,
      credential: { kind: 'session', sessionId: session.id, deviceLabel: session.deviceLabel },
    };
  };

  const fastify = app.getHttpAdapter().getInstance() as unknown as { addHook(name: 'onRequest', hook: Hook): void };
  fastify.addHook('onRequest', identity({ find, signIn: (request, user) => void (request.user = user) }));
  fastify.addHook('onRequest', tracing());
}
