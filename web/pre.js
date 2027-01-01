// Browser glue for the Emscripten simulator build (--pre-js).
//
// - URL query parameters named CROSSPOINT_SIM_* become environment variables,
//   so ?CROSSPOINT_SIM_INPUT_SCRIPT=... works as it does on the command line.
// - The simulated SD card (./fs_) lives in IndexedDB and is saved every
//   second and when the page is hidden. Only one tab per site saves it; other
//   tabs, and browsers without Web Locks, run on a copy that is not kept.
// - files.json next to the page lists files to copy onto a fresh SD card, for
//   example sample books: ["books/sample.epub", ...]. Existing files are kept.
// - Module.simAddFiles copies files the user picks onto the SD card. They
//   stay in this browser, like the rest of the card.

var SIM_SD = '/fs_';
var SIM_SAVE_MS = 1000;
var SIM_LOCK = 'crosspoint-sim-sd';
// One-shot parameters: consumed by this load, not kept for a manual reload.
var SIM_ONE_SHOT = ['CROSSPOINT_SIM_WAKE_REASON'];

// Saving needs the tab lock and a successful load; the card on disk would
// otherwise be overwritten by another tab's or an empty copy.
var simOwnsCard = false;
var simLoaded = false;
var simSaveTimer = null;
var simLockError = false;  // no Web Lock: refused or unsupported
var simStarted = false;    // the SD card is loaded and the firmware runs

// A lasting notice; Emscripten clears Module.setStatus after startup.
function simStatus(text) {
  if (Module.simNotice) Module.simNotice(text);
  else console.warn('simulator: ' + text);
}

function simQueryWithout(names) {
  var params = new URLSearchParams(location.search);
  names.forEach(function (name) { params.delete(name); });
  var query = params.toString();
  return query ? '?' + query : '';
}

Module.preRun = Module.preRun || [];
Module.preRun.push(function () {
  var params = new URLSearchParams(location.search);
  params.forEach(function (value, key) {
    // The SD card must stay at SIM_SD, the folder that is saved.
    if (key.indexOf('CROSSPOINT_SIM_') === 0 && key !== 'CROSSPOINT_SIM_SD') ENV[key] = value;
  });
  if (SIM_ONE_SHOT.some(function (name) { return params.has(name); })) {
    history.replaceState(null, '', location.pathname + simQueryWithout(SIM_ONE_SHOT) + location.hash);
  }

  simPatchIdbfs();
  FS.mkdir(SIM_SD);
  FS.mount(IDBFS, {}, SIM_SD);
  addRunDependency('sim-sd');
  simTakeLock().then(function () {
    FS.syncfs(true, function (err) {
      if (err) {
        console.error('simulator: could not load saved SD card; changes will not be saved', err);
      } else {
        simLoaded = true;
      }
      // Files just loaded from IndexedDB are already saved.
      simTrackWrites = true;
      simSeedFiles().finally(function () {
        removeRunDependency('sim-sd');
      });
    });
  });
});

// Resolves once we know whether this tab owns the saved card.
function simTakeLock() {
  if (!navigator.locks) {
    // Without a lock two tabs would overwrite each other's saves.
    console.error('simulator: no Web Locks; the SD card will not be saved');
    simLockError = true;
    return Promise.resolve();
  }
  return new Promise(function (resolve) {
    navigator.locks.request(SIM_LOCK, { ifAvailable: true }, function (lock) {
      simOwnsCard = lock !== null;
      if (!simOwnsCard) console.warn('simulator: open in another tab; this tab will not save the SD card');
      resolve();
      // Hold the lock for the life of the page.
      return simOwnsCard ? new Promise(function () {}) : null;
    }).catch(function (err) {
      // Locks refused (blocked site data, sandboxed frame): run without saving.
      console.error('simulator: no tab lock; the SD card will not be saved', err);
      simOwnsCard = false;
      simLockError = true;
      resolve();
    });
  });
}

function simSeedFiles() {
  return fetch('files.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : []; })
    .catch(function () { return []; })
    .then(function (files) {
      if (!Array.isArray(files)) {
        console.error('simulator: files.json is not a list of paths');
        return [];
      }
      return Promise.all(files.map(function (path) {
        var dest = SIM_SD + '/' + String(path).replace(/^\/+/, '');
        if (FS.analyzePath(dest).exists) return null;
        return fetch(path).then(function (r) {
          if (!r.ok) throw new Error(r.status + ' ' + path);
          return r.arrayBuffer();
        }).then(function (data) {
          FS.mkdirTree(dest.substring(0, dest.lastIndexOf('/')));
          FS.writeFile(dest, new Uint8Array(data));
        }).catch(function (err) {
          console.error('simulator: could not copy ' + path, err);
        });
      }));
    });
}

// A waiter gets the save's error, if any.
// Each save resolves the waiters that were queued before it started: their
// writes are in its snapshot. Waiters queued during a save wait for the next
// one, which then runs once, so a waiter is never delayed by more than that.
var simSaving = false;
var simQueued = [];        // waiters for the next save
var simSaveAgain = false;  // a save was asked for while one was running
var simResetting = false;  // Reset SD card is in progress: no more saves or reloads

function simSave(done) {
  if (!simOwnsCard || !simLoaded || simResetting) {
    if (done && !simResetting) done();
    return;
  }
  if (done) simQueued.push(done);
  if (simSaving) {
    simSaveAgain = true;
    return;
  }
  simStartSave();
}

// IDBFS saves a file only when its millisecond mtime changed. A write in the
// same millisecond as a save, after the save read the file, would never be
// saved, and truncating or writing nothing leaves mtime unchanged. So writes
// and truncates mark the file dirty, and the next save stores dirty files.
var simTrackWrites = false;     // off while the saved card is loaded
var simListingForSave = false;  // set only while a save lists local files
var simSavingNodes = [];        // dirty files the running save picked up

function simPatchIdbfs() {
  var markDirty = function (node) {
    if (node && simTrackWrites) node.simDirty = true;
  };
  var write = FS.write;
  FS.write = function (stream) {
    var written = write.apply(FS, arguments);
    markDirty(stream.node);
    return written;
  };
  var doTruncate = FS.doTruncate;
  FS.doTruncate = function (stream, node) {
    doTruncate.apply(FS, arguments);
    markDirty(node);
  };
  var getLocalSet = IDBFS.getLocalSet;
  IDBFS.getLocalSet = function (mount, callback) {
    var forSave = simListingForSave;
    simListingForSave = false;
    return getLocalSet.call(IDBFS, mount, function (err, local) {
      if (!err && forSave && local.entries instanceof Map) {
        local.entries.forEach(function (entry, path) {
          var node = FS.lookupPath(path).node;
          if (!node.simDirty) return;
          // Clear before the save reads the file: a later write re-marks it.
          node.simDirty = false;
          simSavingNodes.push(node);
          entry.timestamp = new Date(-1);  // never equal to the saved copy's
        });
      }
      callback(err, local);
    });
  };
}

function simStartSave() {
  var waiters = simQueued;
  simQueued = [];
  simSaveAgain = false;
  simSaving = true;
  simListingForSave = true;
  simSavingNodes = [];
  FS.syncfs(false, function (err) {
    simSaving = false;
    if (err) {
      console.error('simulator: could not save SD card', err);
      // Try these again next time.
      simSavingNodes.forEach(function (node) { node.simDirty = true; });
    }
    simSavingNodes = [];
    if (simResetting) return;
    waiters.forEach(function (done) { done(err); });
    if (simSaveAgain || simQueued.length) simStartSave();
  });
}

// Runs callback once no save is in flight, without starting one.
function simWhenIdle(callback) {
  if (!simSaving) callback();
  else setTimeout(function () { simWhenIdle(callback); }, 50);
}

Module.postRun = Module.postRun || [];
Module.postRun.push(function () {
  simStarted = true;
  if (simLockError) simStatus('This browser does not allow saving here: changes are not saved.');
  else if (!simOwnsCard) simStatus('Open in another tab: changes in this tab are not saved.');
  else if (!simLoaded) simStatus('The saved SD card could not be loaded: changes are not saved.');
  simSaveTimer = setInterval(simSave, SIM_SAVE_MS);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') simSave();
  });
});

// Called by SimulatorWeb::reload. Mirrors the host relaunch after deep sleep:
// pass the wake reason and switch level, and replace the pre-sleep input
// script and screenshot schedule with their *_AFTER_WAKE values.
Module.simReload = function (powerWake, slideSwitch) {
  var params = new URLSearchParams(location.search);
  SIM_ONE_SHOT.forEach(function (name) { params.delete(name); });
  if (powerWake) params.set('CROSSPOINT_SIM_WAKE_REASON', 'power');
  if (slideSwitch >= 0) params.set('CROSSPOINT_SIM_SLIDE_SWITCH', slideSwitch ? 'on' : 'off');
  ['CROSSPOINT_SIM_INPUT_SCRIPT', 'CROSSPOINT_SIM_SCREENSHOTS'].forEach(function (key) {
    var after = params.get(key + '_AFTER_WAKE');
    params.delete(key);
    params.delete(key + '_AFTER_WAKE');
    if (after !== null) params.set(key, after);
  });
  var query = params.toString();
  // Finish an add in progress first, so its files are in the last save.
  simReloading = true;
  simAdding.then(function () {
    simSave(function () {
      location.replace(location.pathname + (query ? '?' + query : '') + location.hash);
    });
  });
};

// The firmware's Bible reader opens EPUBs in /Bibles that hold this entry;
// other files go to /Books.
var SIM_BIBLE_ENTRY = 'META-INF/crosspoint-bible.txt';

// ZIP entry names are stored uncompressed, so search the raw bytes.
function simIsBibleEpub(name, bytes) {
  if (!/\.epub$/i.test(name)) return false;
  var needle = new TextEncoder().encode(SIM_BIBLE_ENTRY);
  var first = needle[0];
  for (var i = bytes.indexOf(first); i !== -1 && i <= bytes.length - needle.length; i = bytes.indexOf(first, i + 1)) {
    var j = 1;
    while (j < needle.length && bytes[i + j] === needle[j]) j++;
    if (j === needle.length) return true;
  }
  return false;
}

var simAdding = Promise.resolve();  // the add in progress, if any
var simReloading = false;           // simReload has started: no new adds

// The firmware rebuilds its library index when this file exists, as after a
// web upload.
var SIM_LIBRARY_DIRTY = '/.crosspoint/library.dirty';

function simWriteFile(dest, bytes) {
  // Write then rename, as firmware uploads do: a file handle already open
  // keeps the old bytes, but the EPUB reader reopens the book by path.
  FS.writeFile(dest + '.part', bytes);
  FS.rename(dest + '.part', dest);
  FS.mkdirTree(SIM_SD + '/.crosspoint');
  FS.writeFile(SIM_SD + SIM_LIBRARY_DIRTY, '');
}

// Copies one File onto the card. Resolves to { path, old, mtime, dirty },
// where old holds the replaced file's bytes (null for a new file) and mtime
// and dirty its save state, or to null when the user kept the existing file.
function simAddFile(file, replace) {
  var name = String(file.name).split(/[\\/]/).pop();
  if (!name || name === '.' || name === '..') return Promise.reject(new Error('bad file name'));
  return file.arrayBuffer().then(function (data) {
    var bytes = new Uint8Array(data);
    var folder = simIsBibleEpub(name, bytes) ? '/Bibles' : '/Books';
    var path = folder + '/' + name;
    var dest = SIM_SD + path;
    var exists = FS.analyzePath(dest).exists;
    if (exists && !(replace && replace(path))) return null;
    var old = exists ? FS.readFile(dest) : null;
    var mtime = exists ? FS.stat(dest).mtime.getTime() : 0;
    var dirty = exists && !!FS.lookupPath(dest).node.simDirty;
    FS.mkdirTree(SIM_SD + folder);
    simWriteFile(dest, bytes);
    return { path: path, old: old, mtime: mtime, dirty: dirty };
  });
}

// Copies browser File objects onto the SD card, then saves it. Resolves to
// { added: [path], failed: [name], kept }, where kept says the card was
// saved. replace(path) is asked before an existing file is overwritten;
// false skips that file.
// IndexedDB refused the save for space: the transaction was not committed.
function simIsQuotaError(err) {
  return !!err && (err.name === 'QuotaExceededError' || err.name === 'AbortError');
}

Module.simAddFiles = function (files, replace) {
  if (!simStarted || simResetting || simReloading) return Promise.reject(new Error('not-ready'));
  var result = { added: [], failed: [], kept: false };
  var changes = [];  // undone if the card cannot hold them
  var next = simAdding;
  Array.prototype.forEach.call(files, function (file) {
    next = next.then(function () {
      return simAddFile(file, replace).then(function (change) {
        if (!change) return;
        if (result.added.indexOf(change.path) === -1) result.added.push(change.path);
        changes.push(change);
      }, function (err) {
        // A folder or an unreadable file: skip it and add the rest.
        console.error('simulator: could not add ' + file.name, err);
        result.failed.push(String(file.name));
      });
    });
  });
  var save = function () { return new Promise(function (resolve) { simSave(resolve); }); };
  var done = next.then(save).then(function (err) {
    result.kept = !err && simOwnsCard && simLoaded && !simResetting;
    // Other errors leave the transaction committed; the timer saves again.
    if (!simIsQuotaError(err) || !changes.length) return result;
    // IDBFS saves in one transaction, so a file that does not fit would
    // block every later save: put the card back as it was.
    // Newest first: one add can write the same path twice.
    changes.slice().reverse().forEach(function (change) {
      var dest = SIM_SD + change.path;
      try {
        if (change.old) {
          simWriteFile(dest, change.old);
          // The firmware keys book caches, reading progress included, by mtime.
          FS.utime(dest, change.mtime, change.mtime);
          // The aborted save left the saved copy as it was: don't write it again.
          FS.lookupPath(dest).node.simDirty = change.dirty;
        } else {
          FS.unlink(dest);
        }
      } catch (e) {
        console.error('simulator: could not undo ' + change.path, e);
      }
    });
    FS.writeFile(SIM_SD + SIM_LIBRARY_DIRTY, '');  // the Library may list them
    result.undone = result.added;
    result.added = [];
    return save().then(function (again) {
      if (again) simStatus('The SD card can no longer be saved: changes are not kept.');
      return result;
    });
  });
  simAdding = done.catch(function () {});
  return done;
};

// Clears the saved SD card and reloads with a fresh one.
Module.simResetStorage = function () {
  clearInterval(simSaveTimer);
  simResetting = true;  // drops later saves and the waiters of a running one
  simQueued = [];
  simWhenIdle(function () {
    IDBFS.quit();  // close our connection so the delete is not blocked
    simDeleteCard();
  });
};

function simDeleteCard() {
  var reload = function () {
    location.replace(location.pathname + simQueryWithout(SIM_ONE_SHOT) + location.hash);
  };
  var request = indexedDB.deleteDatabase(SIM_SD);
  request.onsuccess = request.onerror = reload;
  request.onblocked = function () {
    simStatus('Close the simulator in other tabs to reset the SD card.');
  };
}
