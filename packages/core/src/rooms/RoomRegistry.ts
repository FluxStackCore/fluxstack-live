// @fluxstack/live - Room Registry
//
// Maps room type names to LiveRoom classes.
// Used by LiveRoomManager to instantiate room instances with lifecycle hooks.

import { LiveRoom, type LiveRoomClass } from './LiveRoom'

export class RoomRegistry {
  private rooms = new Map<string, LiveRoomClass>()

  /**
   * Register a LiveRoom subclass.
   * @throws If the class doesn't define a static roomName
   */
  register(roomClass: LiveRoomClass): void {
    const name = roomClass.roomName
    if (!name) {
      throw new Error('LiveRoom subclass must define static roomName')
    }
    if (this.rooms.has(name)) {
      throw new Error(`LiveRoom '${name}' is already registered`)
    }
    this.rooms.set(name, roomClass)
  }

  /**
   * Registra na primeira vez que `$room(Classe, id)` usa a classe. `true` se ela é nova aqui.
   * @throws Se o nome já for de outra classe: as regras de uma sala valeriam para a outra.
   */
  adopt(roomClass: LiveRoomClass): boolean {
    const name = roomClass.roomName
    const current = this.rooms.get(name)
    if (!current) {
      this.register(roomClass)
      return true
    }
    const isReload = current.name === roomClass.name
    // O mesmo arquivo em dois bundles, ou recarregado sem mudança.
    if (current === roomClass || (isReload && String(current) === String(roomClass))) return false
    if (!isReload || process.env.NODE_ENV === 'production') {
      throw new Error(
        `LiveRoom classes ${current.name} and ${roomClass.name} both use roomName '${name}'. Rename one of them.`,
      )
    }
    // Editada com o servidor no ar: as próximas salas usam o código novo.
    this.rooms.set(name, roomClass)
    return false
  }

  /**
   * Get a registered room class by name.
   */
  get(name: string): LiveRoomClass | undefined {
    return this.rooms.get(name)
  }

  /**
   * Check if a room class is registered.
   */
  has(name: string): boolean {
    return this.rooms.has(name)
  }

  /**
   * Resolve a compound room ID (e.g. "chat:lobby") to its registered class.
   * Returns undefined if the prefix doesn't match any registered room.
   */
  resolveFromId(roomId: string): LiveRoomClass | undefined {
    // O nome também pode ter dois-pontos ("game:table" em "game:table:1").
    for (let colon = roomId.indexOf(':'); colon !== -1; colon = roomId.indexOf(':', colon + 1)) {
      const roomClass = this.rooms.get(roomId.substring(0, colon))
      if (roomClass) return roomClass
    }
    return undefined
  }

  /**
   * Get all registered room names.
   */
  getRegisteredNames(): string[] {
    return Array.from(this.rooms.keys())
  }

  /**
   * Check if a value is a LiveRoom subclass.
   */
  static isLiveRoomClass(cls: unknown): cls is LiveRoomClass {
    if (typeof cls !== 'function' || !cls.prototype) return false
    if (typeof (cls as { roomName?: unknown }).roomName !== 'string') return false
    let proto = Object.getPrototypeOf(cls.prototype)
    while (proto) {
      if (proto.constructor === LiveRoom) return true
      proto = Object.getPrototypeOf(proto)
    }
    return false
  }
}
