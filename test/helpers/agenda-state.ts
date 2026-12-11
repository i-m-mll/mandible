import { AgendaPresence, yourMoveItems } from "../../src/agenda/presence.js";
import { AgendaTurns, type AgendaState } from "../../src/agenda/turn-check.js";
import type { Db } from "../../src/db.js";

/** A daemon's agenda state over `db`, with no page connected. */
export const agendaState = (db: Db, publicOrigin = "http://localhost"): AgendaState =>
  ({ turns: new AgendaTurns(), presence: new AgendaPresence((session) => yourMoveItems(db, session)), publicOrigin });
