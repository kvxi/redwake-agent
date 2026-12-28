import AppKit
import ApplicationServices
import ScreenCaptureKit
import ImageIO
import UniformTypeIdentifiers
import Darwin

// Fixed native protocol. No scripts, clipboard, Apple Events, or permission requests.
// Signal handler only sets a sig_atomic_t flag. Event loops release held input
// on their normal stack; forced termination can still defeat cleanup.
var inputCancelled: sig_atomic_t = 0
struct Failure: Error { let code: String }
func fail(_ code: String) throws -> Never { throw Failure(code: code) }
func short(_ value: Any?) -> String? { (value as? String).map { String($0.prefix(512)) } }
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
  return value
}
func element(_ value: CFTypeRef?) -> AXUIElement? {
  guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}
func secure(_ node: AXUIElement) -> Bool {
  (attribute(node, kAXSubroleAttribute) as? String) == kAXSecureTextFieldSubrole
}
func axBounds(_ node: AXUIElement) -> CGRect? {
  guard let p = attribute(node, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
        let s = attribute(node, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
  var point = CGPoint.zero; var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
  return CGRect(origin: point, size: size)
}
func boundsJSON(_ bounds: CGRect) -> [String: Any] {
  ["x": bounds.origin.x, "y": bounds.origin.y, "width": bounds.width, "height": bounds.height]
}
func startIdentity(_ app: NSRunningApplication) -> String? {
  app.launchDate.map { String(format: "%.6f", $0.timeIntervalSince1970) }
}
func windowList() -> [[String: Any]] {
  (CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
}
func cgBounds(_ window: [String: Any]) -> CGRect? {
  guard let bounds = window[kCGWindowBounds as String] as? NSDictionary else { return nil }
  return CGRect(dictionaryRepresentation: bounds)
}
func targetFor(_ window: [String: Any]) -> [String: Any]? {
  guard let pid = window[kCGWindowOwnerPID as String] as? Int32,
        let app = NSRunningApplication(processIdentifier: pid), let bundle = app.bundleIdentifier,
        let start = startIdentity(app), let id = window[kCGWindowNumber as String] as? Int else { return nil }
  return ["schemaVersion": 1, "pid": pid, "bundleId": bundle, "processStart": start, "windowId": id]
}
func resolveTarget(_ target: [String: Any]) throws -> ([String: Any], NSRunningApplication) {
  guard target["schemaVersion"] as? Int == 1, let pid = target["pid"] as? Int32,
        let id = target["windowId"] as? Int, let app = NSRunningApplication(processIdentifier: pid),
        app.bundleIdentifier == target["bundleId"] as? String,
        startIdentity(app) == target["processStart"] as? String, !app.isTerminated else { try fail("target") }
  let matches = windowList().filter { ($0[kCGWindowNumber as String] as? Int) == id && ($0[kCGWindowOwnerPID as String] as? Int32) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
  guard matches.count == 1 else { try fail("target") }
  return (matches[0], app)
}
func axWindow(_ window: [String: Any], _ app: NSRunningApplication) throws -> AXUIElement {
  guard AXIsProcessTrusted() else { try fail("permission") }
  let root = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(root, 0.3)
  guard let candidates = attribute(root, kAXWindowsAttribute) as? [AXUIElement], candidates.count <= 200,
        let bounds = cgBounds(window) else { try fail("target") }
  let title = window[kCGWindowName as String] as? String
  let matches = candidates.filter { candidate in
    guard !secure(candidate), let actual = axBounds(candidate), actual == bounds else { return false }
    return title == nil || (attribute(candidate, kAXTitleAttribute) as? String) == title
  }
  // Public AX APIs do not provide a universally supported CGWindowID attribute.
  // Geometry/title mapping must be unique, never an index or guessed fallback.
  guard matches.count == 1 else { try fail("target") }
  return matches[0]
}
struct Traversal { var nodes: [AXUIElement]; var truncated: Bool }
func traverse(_ root: AXUIElement, maxNodes: Int, maxDepth: Int) -> Traversal {
  var queue: [(AXUIElement, Int)] = [(root, 0)]
  var nodes: [AXUIElement] = []; var index = 0; var truncated = false
  let deadline = Date().addingTimeInterval(2)
  while index < queue.count {
    if nodes.count >= maxNodes || Date() > deadline { truncated = true; break }
    let (node, depth) = queue[index]; index += 1
    if secure(node) { continue }
    if nodes.contains(where: { CFEqual($0, node) }) { continue }
    nodes.append(node)
    var count: CFIndex = 0
    guard AXUIElementGetAttributeValueCount(node, kAXChildrenAttribute as CFString, &count) == .success, count > 0 else { continue }
    if depth >= maxDepth { truncated = true; continue }
    let limit = min(count, maxNodes - queue.count)
    if limit < count { truncated = true }
    if limit <= 0 { continue }
    var children: CFArray?
    if AXUIElementCopyAttributeValues(node, kAXChildrenAttribute as CFString, 0, limit, &children) == .success,
       let values = children as? [AXUIElement] {
      queue.append(contentsOf: values.map { ($0, depth + 1) })
    }
  }
  return Traversal(nodes: nodes, truncated: truncated)
}
func nodeJSON(_ node: AXUIElement) -> [String: Any] {
  var result: [String: Any] = [:]
  for (key, attr) in [("role", kAXRoleAttribute), ("identifier", kAXIdentifierAttribute), ("title", kAXTitleAttribute)] {
    if let value = short(attribute(node, attr)) { result[key] = value }
  }
  if let bounds = axBounds(node) { result["bounds"] = boundsJSON(bounds) }
  if let enabled = attribute(node, kAXEnabledAttribute) as? Bool { result["enabled"] = enabled }
  if let focused = attribute(node, kAXFocusedAttribute) as? Bool { result["focused"] = focused }
  var actions: CFArray?
  if AXUIElementCopyActionNames(node, &actions) == .success { result["actions"] = (actions as? [String] ?? []).prefix(20).map { String($0.prefix(128)) } }
  // Values are deliberately omitted for all elements, not just known secure roles.
  return result
}
func displays() -> [[String: Any]] {
  var ids = [CGDirectDisplayID](repeating: 0, count: 32); var count: UInt32 = 0
  guard CGGetActiveDisplayList(32, &ids, &count) == .success else { return [] }
  return ids.prefix(Int(count)).map { id in
    let bounds = CGDisplayBounds(id)
    return ["id": id, "logicalBounds": boundsJSON(bounds), "pixelWidth": CGDisplayPixelsWide(id), "pixelHeight": CGDisplayPixelsHigh(id), "coordinateSpace": "desktop-logical-top-left"]
  }
}
func doctor() -> [String: Any] {
  let ax = AXIsProcessTrusted()
  let input = ax && CGPreflightPostEventAccess()
  return ["platform": "darwin", "backend": "native-macos-v1", "permissions": ["accessibility": ax ? "granted" : "denied", "screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "denied"],
          "capabilities": ["observe", "captureWindow", "launch"] + (ax ? ["activate", "moveWindow", "resizeWindow", "press", "focus"] : []) + (input ? ["typeText", "key", "click", "scroll", "drag"] : []),
          "limitations": ["Experimental native backend; live platform matrix must be verified separately.", "Permission identity is the rwa-desktop helper (the launching terminal may also be attributed by macOS).", "No Apple Events are used. No permissions are requested automatically.", "AX window mapping requires unique geometry/title correspondence; ambiguity fails closed.", "Window-ID reuse within a running process cannot always be detected.", "Keyboard delivery is unacknowledged and returns unknown; observe before continuing. Pointer input requires foreground target, unchanged geometry, and unoccluded hit checks; delivery is unacknowledged. Minimized-window and whole-screen captures are unsupported.", "GUI changes by other actors cannot be made atomic with these operations."]]
}
@available(macOS 14.0, *)
func capture(_ target: [String: Any], path: String) async throws -> [String: Any] {
  guard CGPreflightScreenCaptureAccess() else { try fail("permission") }
  let (before, _) = try resolveTarget(target)
  guard let source = cgBounds(before), source.width > 0, source.height > 0,
        source.width * source.height <= 4_000_000, before[kCGWindowIsOnscreen as String] as? Bool == true else { try fail("capability") }
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
  let matches = content.windows.filter { Int($0.windowID) == target["windowId"] as? Int && $0.owningApplication?.processID == target["pid"] as? Int32 }
  guard matches.count == 1 else { try fail("target") }
  let configuration = SCStreamConfiguration()
  configuration.width = Int(ceil(source.width)); configuration.height = Int(ceil(source.height))
  configuration.showsCursor = false
  configuration.ignoreShadowsSingleWindow = true
  let filter = SCContentFilter(desktopIndependentWindow: matches[0])
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
  let (after, _) = try resolveTarget(target)
  guard cgBounds(after) == source, image.width * image.height <= 4_000_000 else { try fail("target") }
  // Normalize to supported non-interlaced 8-bit RGB-alpha before encoding.
  guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { try fail("execution") }
  context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
  guard let normalized = context.makeImage() else { try fail("execution") }
  let data = NSMutableData()
  guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { try fail("execution") }
  CGImageDestinationAddImage(destination, normalized, nil)
  guard CGImageDestinationFinalize(destination), data.length <= 4 * 1024 * 1024 else { try fail("capability") }
  let fd = open(path, O_WRONLY | O_NOFOLLOW)
  guard fd >= 0 else { try fail("execution") }
  defer { close(fd) }
  var info = stat()
  guard fstat(fd, &info) == 0, info.st_uid == getuid(), (info.st_mode & 0o777) == 0o600, (info.st_mode & S_IFMT) == S_IFREG, info.st_size == 0 else { try fail("execution") }
  let bytes = data as Data
  try bytes.withUnsafeBytes { buffer in
    var offset = 0
    while offset < buffer.count {
      let written = write(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
      guard written > 0 else { try fail("execution") }
      offset += written
    }
  }
  return ["mode": "window", "sourceBounds": boundsJSON(source), "width": image.width, "height": image.height, "coordinateSpace": "desktop-logical-top-left", "scaleX": Double(image.width) / source.width, "scaleY": Double(image.height) / source.height]
}
@available(macOS 14.0, *)
func observe(_ request: [String: Any], capturePath: String?) async throws -> [String: Any] {
  let target = request["target"] as? [String: Any]
  let maxNodes = min(500, max(1, request["maxNodes"] as? Int ?? 200))
  let maxDepth = min(20, max(1, request["maxDepth"] as? Int ?? 8))
  var windows: [[String: Any]] = []; var unavailable: [String] = []; var truncated = false
  let rows: [[String: Any]]
  if let target { rows = [try resolveTarget(target).0] } else { rows = windowList() }
  for row in rows {
    guard row[kCGWindowLayer as String] as? Int == 0, let reference = targetFor(row) else { continue }
    if let app = request["app"] as? String, reference["bundleId"] as? String != app { continue }
    if windows.count >= 200 { truncated = true; break }
    var item: [String: Any] = ["target": reference]
    if let title = short(row[kCGWindowName as String]) { item["title"] = title }
    if let bounds = cgBounds(row) { item["bounds"] = boundsJSON(bounds) }
    item["onScreen"] = row[kCGWindowIsOnscreen as String] as? Bool ?? false
    windows.append(item)
  }
  var result: [String: Any] = ["observationId": UUID().uuidString, "windows": windows, "displays": displays()]
  if let foreground = NSWorkspace.shared.frontmostApplication {
    result["foreground"] = ["pid": foreground.processIdentifier, "bundleId": foreground.bundleIdentifier ?? ""]
  }
  if let target {
    do {
      let (row, app) = try resolveTarget(target)
      let root = try axWindow(row, app)
      let tree = traverse(root, maxNodes: maxNodes, maxDepth: maxDepth)
      result["elements"] = tree.nodes.map(nodeJSON)
      truncated = truncated || tree.truncated
    } catch { unavailable.append("accessibility: permission denied, ambiguous mapping, or unavailable") }
  } else { unavailable.append("accessibility: select an explicit window target") }
  if request["capture"] as? String == "window" {
    guard let target, let capturePath else { try fail("validation") }
    do { result["capture"] = try await capture(target, path: capturePath) }
    catch { unavailable.append("capture: permission denied, target changed, or unsupported scope"); result["captureError"] = true }
  }
  result["truncated"] = truncated; result["unavailable"] = unavailable
  return result
}
func settable(_ node: AXUIElement, _ name: String) -> Bool {
  var value = DarwinBoolean(false)
  return AXUIElementIsAttributeSettable(node, name as CFString, &value) == .success && value.boolValue
}
// Input events are addressed to the intended PID, not broadcast to the current
// foreground process. Checks cannot make focus changes and delivery atomic.
func keyboardFocus(_ target: [String: Any], window: AXUIElement, expected: AXUIElement?) throws -> AXUIElement {
  let (_, app) = try resolveTarget(target)
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { try fail("target") }
  let root = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(root, 0.3)
  guard let focusedWindow = element(attribute(root, kAXFocusedWindowAttribute)), CFEqual(focusedWindow, window),
        let focused = element(attribute(root, kAXFocusedUIElementAttribute)), !secure(focused),
        attribute(focused, kAXEnabledAttribute) as? Bool != false else { try fail("target") }
  if let expected, !CFEqual(expected, focused) { try fail("target") }
  // Do not combine synthetic input with keys/modifiers physically held by a user.
  let flags = CGEventSource.flagsState(.combinedSessionState)
  guard flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift]).isEmpty else { try fail("target") }
  return focused
}
func keyboardAction(_ request: [String: Any], target: [String: Any], window: AXUIElement, node: AXUIElement) throws -> [String: Any] {
  guard CGPreflightPostEventAccess(), let pid = target["pid"] as? Int32,
        let type = request["type"] as? String else { try fail("permission") }
  let source = CGEventSource(stateID: .privateState)
  var events: [(CGEvent, CGEvent)] = []
  if type == "typeText" {
    guard let text = request["text"] as? String, !text.isEmpty, text.utf16.count <= 4096,
          [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(attribute(node, kAXRoleAttribute) as? String ?? "") else { try fail("validation") }
    // One Unicode scalar per pair avoids splitting surrogate pairs. No clipboard,
    // AX set-value substitution, layout-dependent letter keycodes, or text echo.
    for scalar in text.unicodeScalars {
      guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
            let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { try fail("execution") }
      let units = Array(String(scalar).utf16)
      down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      events.append((down, up))
    }
  } else {
    let codes: [String: CGKeyCode] = ["Enter": 36, "Tab": 48, "Escape": 53, "Backspace": 51, "Delete": 117,
      "ArrowLeft": 123, "ArrowRight": 124, "ArrowUp": 126, "ArrowDown": 125, "Home": 115, "End": 119, "PageUp": 116, "PageDown": 121]
    guard let key = request["key"] as? String, let code = codes[key],
          let modifiers = request["modifiers"] as? [String], modifiers.count <= 4,
          Set(modifiers).count == modifiers.count else { try fail("validation") }
    let mapping: [String: CGEventFlags] = ["Command": .maskCommand, "Control": .maskControl, "Option": .maskAlternate, "Shift": .maskShift]
    var flags: CGEventFlags = []
    for modifier in modifiers {
      guard let flag = mapping[modifier] else { try fail("validation") }
      flags.insert(flag)
    }
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else { try fail("execution") }
    down.flags = flags
    up.flags = []
    events.append((down, up))
  }
  let expected = try keyboardFocus(target, window: window, expected: type == "typeText" ? node : nil)
  var posted = false
  do {
    for (down, up) in events {
      guard inputCancelled == 0 else { try fail("execution") }
      _ = try keyboardFocus(target, window: window, expected: expected)
      // No suspension between down and matching up; cleanup also covers normal
      // unwinding. SIGKILL/OS failure can still prevent release.
      do {
        defer { up.postToPid(pid) }
        down.postToPid(pid)
        posted = true
      }
    }
  } catch {
    if posted { return ["status": "unknown", "code": "execution"] }
    throw error
  }
  // Posting has no delivery acknowledgement. Never claim successful text entry
  // solely because events were queued. Stop the batch and require observation.
  return ["status": "unknown", "code": "execution"]
}
func pointerPoint(_ value: Any?, bounds: CGRect) throws -> CGPoint {
  guard let point = value as? [String: Any], let x = point["x"] as? Double, let y = point["y"] as? Double,
        x.isFinite, y.isFinite, x >= 0, y >= 0, x < bounds.width, y < bounds.height else { try fail("validation") }
  return CGPoint(x: bounds.minX + x, y: bounds.minY + y)
}
func pointerCheck(_ target: [String: Any], expected: CGRect, point: CGPoint) throws {
  guard inputCancelled == 0 else { try fail("execution") }
  let (row, app) = try resolveTarget(target)
  guard cgBounds(row) == expected, row[kCGWindowIsOnscreen as String] as? Bool == true,
        NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier,
        let id = target["windowId"] as? Int else { try fail("target") }
  let window = try axWindow(row, app)
  let root = AXUIElementCreateApplication(app.processIdentifier)
  guard let focused = element(attribute(root, kAXFocusedWindowAttribute)), CFEqual(focused, window) else { try fail("target") }
  // CG enumeration is front-to-back. Reject occlusion instead of clicking through.
  let top = windowList().first { item in
    guard item[kCGWindowIsOnscreen as String] as? Bool == true,
          (item[kCGWindowAlpha as String] as? Double ?? 1) > 0,
          let rectangle = cgBounds(item) else { return false }
    return rectangle.contains(point)
  }
  guard top?[kCGWindowNumber as String] as? Int == id else { try fail("target") }
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
        let hit, !secure(hit) else { try fail("target") }
  var hitPid: pid_t = 0
  guard AXUIElementGetPid(hit, &hitPid) == .success, hitPid == app.processIdentifier else { try fail("target") }
  let flags = CGEventSource.flagsState(.combinedSessionState)
  guard flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift]).isEmpty else { try fail("target") }
}
func pointerAction(_ request: [String: Any]) throws -> [String: Any] {
  guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else { try fail("permission") }
  guard let target = request["target"] as? [String: Any], let type = request["type"] as? String,
        request["coordinateSpace"] as? String == "window-logical",
        let geometry = request["expectedBounds"] as? [String: Any],
        let x = geometry["x"] as? Double, let y = geometry["y"] as? Double,
        let width = geometry["width"] as? Double, let height = geometry["height"] as? Double,
        [x, y, width, height].allSatisfy({ $0.isFinite }), width > 0, height > 0 else { try fail("validation") }
  let bounds = CGRect(x: x, y: y, width: width, height: height)
  let start = try pointerPoint(request["point"], bounds: bounds)
  let end = type == "drag" ? try pointerPoint(request["to"], bounds: bounds) : start
  guard !CGEventSource.buttonState(.combinedSessionState, button: .left),
        !CGEventSource.buttonState(.combinedSessionState, button: .right) else { try fail("target") }
  let source = CGEventSource(stateID: .privateState)
  if type == "scroll" {
    guard let dx = request["deltaX"] as? Int32, let dy = request["deltaY"] as? Int32,
          abs(Int64(dx)) <= 1000, abs(Int64(dy)) <= 1000,
          let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { try fail("validation") }
    try pointerCheck(target, expected: bounds, point: start)
    event.location = start
    event.post(tap: .cghidEventTap)
    return ["status": "unknown", "code": "execution"]
  }
  let duration = request["durationMs"] as? Int ?? 100
  guard type == "click" || (type == "drag" && duration >= 100 && duration <= 2000),
        let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
        let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: start, mouseButton: .left) else { try fail("validation") }
  let steps = type == "drag" ? max(2, duration / 16) : 0
  // Allocate and validate the entire path before pressing a button.
  var moves: [CGEvent] = []
  if steps > 0 {
    for step in 1...steps {
      let fraction = Double(step) / Double(steps)
      let location = CGPoint(x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction)
      guard let event = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: location, mouseButton: .left) else { try fail("execution") }
      moves.append(event)
    }
  }
  try pointerCheck(target, expected: bounds, point: start)
  // Keep up at the last dispatched location if the target changes mid-drag.
  defer { up.post(tap: .cghidEventTap) }
  down.post(tap: .cghidEventTap)
  do {
    for move in moves {
      usleep(useconds_t(duration * 1000 / steps))
      try pointerCheck(target, expected: bounds, point: move.location)
      move.post(tap: .cghidEventTap)
      up.location = move.location
    }
  } catch { return ["status": "unknown", "code": "execution"] }
  return ["status": "unknown", "code": "execution"]
}
func action(_ request: [String: Any]) async throws -> [String: Any] {
  guard let type = request["type"] as? String else { try fail("validation") }
  guard inputCancelled == 0 else { try fail("execution") }
  if ["click", "scroll", "drag"].contains(type) { return try pointerAction(request) }
  if type == "launch" {
    guard let bundle = request["bundleId"] as? String,
          let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { try fail("target") }
    let config = NSWorkspace.OpenConfiguration(); config.activates = false
    _ = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
    return ["status": "succeeded"]
  }
  guard ["activate", "moveWindow", "resizeWindow", "press", "focus", "typeText", "key"].contains(type) else { try fail("capability") }
  guard let target = request["target"] as? [String: Any] else { try fail("validation") }
  let (row, app) = try resolveTarget(target)
  let window = try axWindow(row, app)
  var node = window
  if type == "press" || type == "focus" || type == "typeText" {
    guard let selector = request["selector"] as? [String: Any], let role = selector["role"] as? String,
          selector["identifier"] as? String != nil || selector["title"] as? String != nil else { try fail("validation") }
    let tree = traverse(window, maxNodes: 500, maxDepth: 20)
    guard !tree.truncated else { try fail("target") }
    let matches = tree.nodes.filter { item in
      if (attribute(item, kAXRoleAttribute) as? String) != role { return false }
      if let id = selector["identifier"] as? String, (attribute(item, kAXIdentifierAttribute) as? String) != id { return false }
      if let title = selector["title"] as? String, (attribute(item, kAXTitleAttribute) as? String) != title { return false }
      return !secure(item)
    }
    guard matches.count == 1, attribute(matches[0], kAXEnabledAttribute) as? Bool != false else { try fail("target") }
    node = matches[0]
  }
  // Re-resolve after AX traversal, rejecting concurrent mapping/layout changes.
  let (fresh, freshApp) = try resolveTarget(target)
  let freshWindow = try axWindow(fresh, freshApp)
  guard CFEqual(window, freshWindow), cgBounds(row) == cgBounds(fresh) else { try fail("target") }
  if type == "typeText" || type == "key" { return try keyboardAction(request, target: target, window: window, node: node) }
  let status: AXError
  switch type {
  case "activate":
    guard app.activate(options: []) else { return ["status": "unknown", "code": "execution"] }
    status = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
  case "press":
    var actions: CFArray?
    guard AXUIElementCopyActionNames(node, &actions) == .success,
          (actions as? [String] ?? []).contains(kAXPressAction) else { try fail("capability") }
    status = AXUIElementPerformAction(node, kAXPressAction as CFString)
  case "focus":
    guard settable(node, kAXFocusedAttribute) else { try fail("capability") }
    status = AXUIElementSetAttributeValue(node, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  case "moveWindow":
    guard let x = request["x"] as? Double, let y = request["y"] as? Double, x.isFinite, y.isFinite,
          abs(x) <= 65536, abs(y) <= 65536, settable(window, kAXPositionAttribute) else { try fail("capability") }
    var point = CGPoint(x: x, y: y)
    status = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &point)!)
  case "resizeWindow":
    guard let width = request["width"] as? Double, let height = request["height"] as? Double,
          width > 0, height > 0, width <= 32768, height <= 32768, settable(window, kAXSizeAttribute) else { try fail("capability") }
    var size = CGSize(width: width, height: height)
    status = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
  default: try fail("capability")
  }
  // AX may report failure after delivering an action; do not imply it was undone.
  return status == .success ? ["status": "succeeded"] : ["status": "unknown", "code": "execution"]
}

@main struct DesktopHelper {
  static func main() async {
    umask(0o077)
    signal(SIGTERM) { _ in inputCancelled = 1 }
    signal(SIGINT) { _ in inputCancelled = 1 }
    var response: [String: Any]
    do {
      var input = Data()
      while let chunk = try FileHandle.standardInput.read(upToCount: 4096), !chunk.isEmpty {
        input.append(chunk)
        guard input.count <= 65_536 else { try fail("validation") }
      }
      guard let payload = try JSONSerialization.jsonObject(with: input) as? [String: Any],
            payload["schemaVersion"] as? Int == 1, let command = payload["command"] as? String else { try fail("validation") }
      let request = payload["request"] as? [String: Any] ?? [:]
      let result: [String: Any]
      if command == "doctor" { result = doctor() }
      else if command == "observe" {
        if #available(macOS 14.0, *) { result = try await observe(request, capturePath: payload["capturePath"] as? String) }
        else { try fail("capability") }
      } else if command == "action" { result = try await action(request) }
      else { try fail("validation") }
      response = ["schemaVersion": 1, "result": result]
    } catch let failure as Failure {
      response = ["schemaVersion": 1, "error": ["code": failure.code]]
    } catch {
      response = ["schemaVersion": 1, "error": ["code": "execution"]]
    }
    if let data = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]) {
      FileHandle.standardOutput.write(data); FileHandle.standardOutput.write(Data([10]))
    }
  }
}
