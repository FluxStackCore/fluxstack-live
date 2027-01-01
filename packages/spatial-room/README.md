# @fluxstack/live/spatial

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/spatial-room`, only repeats `@fluxstack/live/spatial` and gets no more versions.

**In a big world, nobody needs to hear about everybody.**

A regular [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) room sends each event to every member. That is right for a chat and wrong for a map with a thousand players moving. These rooms keep a grid of who is where and deliver events only to who is near.

With 1000 players spread over the map, one movement reaches:

| World                                      | Regular room | Spatial room |
| ------------------------------------------ | ------------ | ------------ |
| 2D, 1000×1000 units, cells of 100          | 999 players  | **86**       |
| 3D voxel, 30×30×30 chunks, view distance 1 | 999 players  | **33**       |

Both numbers are printed by this package's tests, which always use the same positions.

## Install

```bash
bun add @fluxstack/live
```

## A 2D map

```ts
import { SpatialLiveRoom } from '@fluxstack/live/spatial'

interface GameEvents {
  moved: { id: string; x: number; y: number }
}

export class GameRoom extends SpatialLiveRoom<{ online: number }, {}, GameEvents> {
  static roomName = 'game'
  static defaultState = { online: 0 }
  static $options = { clientEvents: [] } // browsers cannot emit events themselves
  static spatial = {
    dimensions: 2 as const,
    cellSize: 100, // world units per cell
    defaultRange: 1, // sees its own cell and the 8 around it
  }

  move(componentId: string, x: number, y: number) {
    this.setMemberPosition(componentId, [x, y])
    this.emitNearby(componentId, 'moved', { id: componentId, x, y }) // only who is near
  }
}
```

It is a normal `LiveRoom`. Register it in `new LiveServer({ rooms: [GameRoom] })`. In a component, enter with `await this.$room(GameRoom, 'map-1').join()` and move with `this.$room(GameRoom, 'map-1').move(this.id, x, y)`.

The event goes straight to the browsers of the nearby players. Listen to it on the screen, with the full room id. In React:

```tsx
import { useEffect } from 'react'
import { useLiveComponent } from '@fluxstack/live/react'

export function Map() {
  const player = useLiveComponent('Player', { hp: 100 })

  useEffect(() => {
    if (!player.$ready) return
    return player.$room('game:map-1').on('moved', (move) => console.log(move))
  }, [player.$ready])

  return null
}
```

`room.on` inside a server component does not receive these events, only the ones sent with `emit`.

Room **state** still goes to every member. Keep it for what everyone needs, and send what happens at each point of the map as events. If you override `onLeave`, call `super.onLeave(ctx)`: that is what takes the player off the grid.

## A voxel world

`ChunkRoom` comes set for 3D: chunks of 16 and view distance 1, which makes 27 visible chunks.

```ts
import { ChunkRoom } from '@fluxstack/live/spatial'

interface WorldEvents {
  blockPlaced: { x: number; y: number; z: number; type: number }
}

export class WorldRoom extends ChunkRoom<{}, {}, WorldEvents> {
  static roomName = 'world'
  static defaultState = {}
  static $options = { clientEvents: [] }

  placeBlock(componentId: string, x: number, y: number, z: number, type: number) {
    this.setMemberWorldPosition(componentId, x, y, z)
    this.emitInChunkRange(componentId, 'blockPlaced', { x, y, z, type })
  }
}
```

To change one setting, declare only that one. The fields you leave out come from the class you extend:

```ts
export class FarWorldRoom extends ChunkRoom {
  static roomName = 'far-world'
  static spatial = { defaultRange: 2 } // still 3D, with chunks of 16
}
```

This goes for any subclass of a room: one that extends `FarWorldRoom` with `static spatial = { cellSize: 32 }` also sees 2 chunks away. A room that extends `SpatialLiveRoom` directly starts from 2D, cells of 100 and range 1.

## API

### `SpatialLiveRoom`

| Method                                         | What it does                                                                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setMemberPosition(id, [x, y])` or `[x, y, z]` | Places or moves a member. Returns `true` if it changed cell                                                                                                                            |
| `emitNearby(id, event, data, opts?)`           | Sends to who is within `opts.range` cells of the member (default `defaultRange`), without the member itself unless `includeSelf`. A member with no position yet falls back to everyone |
| `emitAtPosition([x, y], event, data, opts?)`   | Sends to who is near a point: an explosion, a drop                                                                                                                                     |
| `getMemberCell(id)`                            | Cell of the member, or `undefined`                                                                                                                                                     |
| `getVisibleMembers(id, range?)`                | Who can see this member                                                                                                                                                                |
| `getOccupiedCellCount()`                       | How many cells have someone, to tune `cellSize`                                                                                                                                        |

### `ChunkRoom` adds

| Method                                          | What it does                                |
| ----------------------------------------------- | ------------------------------------------- |
| `setMemberWorldPosition(id, x, y, z)`           | `setMemberPosition` with separate arguments |
| `setMemberChunk(id, [cx, cy, cz])`              | Places the member at the origin of a chunk  |
| `getMemberChunk(id)`                            | Chunk of the member, or `undefined`         |
| `emitInChunkRange(id, event, data, opts?)`      | Another name for `emitNearby`               |
| `emitAtChunk([cx, cy, cz], event, data, opts?)` | Sends to who is near a chunk                |

`chunkToWorld(chunk, size)` and `worldToChunk(position, size)` convert between the two coordinates.

### `SpatialGrid`, without a room

The index on its own, for bots, NPCs and anything else that needs neighbours:

```ts
import { SpatialGrid } from '@fluxstack/live/spatial'

const grid = new SpatialGrid<string>({ dimensions: 2, cellSize: 50 })
grid.setPosition('npc-1', [120, 80])
grid.setPosition('npc-2', [125, 85])

grid.queryNear([100, 100], 1) // Set { 'npc-1', 'npc-2' }
grid.queryNearMember('npc-1') // Set { 'npc-2' }
```

Inside a room, the same object is in `this.grid`.

## Choosing `cellSize`

Start with the distance at which players interact. If bullets are visible up to 500 units away, `cellSize: 500` with range 1 covers a square of 1500.

Then look at `getOccupiedCellCount()`. A handful of cells for hundreds of players means cells too big: everyone is together and nothing is filtered. Thousands of cells for few players means cells too small.

## What it does not do

- **Shapes.** Cells are squares or cubes: no circles, view cones or occlusion. Filter the result of `queryNear` for that.
- **Balancing.** All cells have the same size, so a crowded square next to an empty desert stays crowded. That case asks for a quadtree or an R-tree.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
