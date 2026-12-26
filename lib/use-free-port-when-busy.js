/** @typedef {import('./types').SoundingSailsApp} SoundingSailsApp */

/**
 * Let a test app move to a free port when its configured port is taken.
 *
 * `node --test` runs files in parallel processes, so two files that lift the
 * same app compete for one port. Checking the port up front would race between
 * those processes, and Sails exits the process on `EADDRINUSE`, so the retry has
 * to wrap the listen call itself.
 *
 * @param {SoundingSailsApp} sails
 * @param {(port: number, busyPort: number) => void} [onFallback]
 * @returns {void}
 */
function useFreePortWhenBusy(sails, onFallback = () => {}) {
  const server = sails.hooks?.http?.server

  if (typeof server?.listen !== 'function') {
    return
  }

  const listen = server.listen

  server.listen = function listenOnFreePort(...args) {
    server.listen = listen

    // Hold back Sails' own error listener until we know the retry failed too.
    const errorListeners = server.rawListeners('error')
    let retried = false

    function restore() {
      server.removeListener('error', onError)
      server.removeListener('listening', onListening)
      errorListeners.forEach((listener) => server.on('error', listener))
    }

    function onError(error) {
      if (error.code === 'EADDRINUSE' && !retried) {
        retried = true
        // The first call already registered its callback for `listening`.
        listen.call(server, 0, ...args.slice(1).filter((arg) => typeof arg !== 'function'))
        return
      }

      restore()
      server.emit('error', error)
    }

    function onListening() {
      restore()

      if (retried) {
        const busyPort = sails.config.port
        sails.config.port = server.address().port
        onFallback(sails.config.port, busyPort)
      }
    }

    server.removeAllListeners('error')
    server.on('error', onError)
    server.on('listening', onListening)

    return listen.apply(server, args)
  }
}

module.exports = {
  useFreePortWhenBusy,
}
