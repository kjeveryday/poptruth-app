// ── Scene control — the brand slates ──────────────────────────────────────────
//
// The streamer's stream has four looks: "starting soon", the debate itself (`live`), "be
// right back", and an end-of-stream "recap". Changing between them is one durable event,
// `producer.scene_changed`; this file is the only thing that emits it. It decides nothing
// about what the slates look like (the overlay page) or what happens to cards while one is
// up (the composer, overlay/composer.ts "Scenes").
//
// Not in the live path in the sense of CLAUDE.md non-negotiable 2: no analysis waits on a
// scene, and the system runs correctly if nobody ever changes it (the default is `live`,
// which is the behaviour before scenes existed). The one automatic change is the recap at
// session end, requested by main.ts.

import { SCENES, type Scene } from '../core/envelope.ts';
import type { SessionBus } from '../core/bus.ts';

export interface SceneControl {
  current(): Scene;
  /**
   * Sets the scene and records it. Returns false (and emits nothing) when it is already
   * that scene. `auto` marks a change the system made, not the operator.
   */
  set(scene: Scene, opts?: { auto?: boolean }): boolean;
}

export function isScene(value: string): value is Scene {
  return (SCENES as readonly string[]).includes(value);
}

export function createSceneControl(bus: Pick<SessionBus, 'emit'>, initial: Scene = 'live'): SceneControl {
  let current: Scene = initial;
  return {
    current: () => current,
    set(scene, opts = {}) {
      if (scene === current) return false;
      const previous = current;
      current = scene; // set first: subscribers run inside emit and may ask
      try {
        bus.emit('producer.scene_changed', { scene, previous, auto: opts.auto === true });
      } catch (error) {
        current = previous; // the change was not recorded, so it did not happen
        throw error;
      }
      return true;
    },
  };
}
