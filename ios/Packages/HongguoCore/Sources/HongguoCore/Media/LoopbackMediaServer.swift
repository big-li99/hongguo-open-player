// SPDX-License-Identifier: GPL-3.0-only
// Lightweight local loopback HTTP/1.1 media server bound strictly to 127.0.0.1
// via Apple Network.framework (NWListener) with per-session token and HTTP 206 Range support for AVPlayer.

import Foundation
import Network

public enum LoopbackServerError: Error, LocalizedError, Sendable {
    case failedToStart(String)
    case notRunning

    public var errorDescription: String? {
        switch self {
        case .failedToStart(let msg): return "本地媒体服务启动失败: \(msg)"
        case .notRunning: return "本地媒体服务未运行"
        }
    }
}

public struct LoopbackRecoveryResult: Sendable, Equatable {
    public let port: UInt16
    public let restarted: Bool
    public let portChanged: Bool

    public init(port: UInt16, restarted: Bool, portChanged: Bool) {
        self.port = port
        self.restarted = restarted
        self.portChanged = portChanged
    }
}

public final class LoopbackMediaServer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.bigli99.hongguo.loopback-media", qos: .userInitiated)
    private let probeQueue = DispatchQueue(label: "com.bigli99.hongguo.loopback-probe", qos: .userInitiated)
    private let lock = NSLock()

    private var listener: NWListener?
    private var boundPort: UInt16 = 0
    private var lastBoundPort: UInt16 = 0
    private var inFlightStart: (id: UUID, task: Task<UInt16, Error>)?
    private var inFlightHealthCheck: (id: UUID, task: Task<LoopbackRecoveryResult, Error>)?
    private let sessionToken: String
    private var sources: [String: any MediaByteSource] = [:]
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]

    public init() {
        self.sessionToken = CryptoPrimitives.hexString(CryptoPrimitives.randomBytes(24), uppercase: false)
    }

    public var port: UInt16 {
        lock.withLock { boundPort }
    }

    public var isRunning: Bool {
        lock.withLock { listener != nil && boundPort > 0 }
    }

    public func isURLMatchingCurrentPort(_ url: URL) -> Bool {
        let activePort = lock.withLock { listener != nil ? boundPort : 0 }
        guard activePort > 0 else { return false }
        return url.port == Int(activePort)
    }

    /// Starts the loopback listener on 127.0.0.1, preferring the previously bound port if available.
    /// Concurrent callers share the same in-flight startup task to avoid spawning duplicate listeners.
    @discardableResult
    public func ensureRunning() async throws -> UInt16 {
        enum StartAction {
            case alreadyRunning(UInt16)
            case join(Task<UInt16, Error>)
            case start(UUID, Task<UInt16, Error>)
        }

        let action: StartAction = lock.withLock {
            if listener != nil && boundPort > 0 {
                return .alreadyRunning(boundPort)
            }
            if let existing = inFlightStart {
                return .join(existing.task)
            }
            let preferredPort = lastBoundPort > 0 ? lastBoundPort : nil
            let taskId = UUID()
            let task = Task<UInt16, Error> {
                try await self.startWithPreferredPortFallback(preferredPort: preferredPort)
            }
            inFlightStart = (taskId, task)
            return .start(taskId, task)
        }

        switch action {
        case .alreadyRunning(let port):
            return port
        case .join(let task):
            return try await task.value
        case .start(let taskId, let task):
            defer {
                lock.withLock {
                    if inFlightStart?.id == taskId {
                        inFlightStart = nil
                    }
                }
            }
            return try await task.value
        }
    }

    /// Actively verifies the loopback listener responds on 127.0.0.1 (catching iOS background socket reclaim)
    /// and restarts it if unreachable, preferring the previous port before falling back to an ephemeral port.
    /// Concurrent callers share the same in-flight recovery task.
    @discardableResult
    public func ensureHealthy(probeTimeoutSeconds: Double = 0.3) async throws -> LoopbackRecoveryResult {
        enum HealthAction {
            case join(Task<LoopbackRecoveryResult, Error>)
            case run(UUID, Task<LoopbackRecoveryResult, Error>)
        }

        let action: HealthAction = lock.withLock {
            if let existing = inFlightHealthCheck {
                return .join(existing.task)
            }
            let taskId = UUID()
            let task = Task<LoopbackRecoveryResult, Error> {
                try await self.performHealthCheckAndRecover(probeTimeoutSeconds: probeTimeoutSeconds)
            }
            inFlightHealthCheck = (taskId, task)
            return .run(taskId, task)
        }

        switch action {
        case .join(let task):
            return try await task.value
        case .run(let taskId, let task):
            defer {
                lock.withLock {
                    if inFlightHealthCheck?.id == taskId {
                        inFlightHealthCheck = nil
                    }
                }
            }
            return try await task.value
        }
    }

    private func performHealthCheckAndRecover(probeTimeoutSeconds: Double) async throws -> LoopbackRecoveryResult {
        let (runningPort, previousPort): (UInt16, UInt16) = lock.withLock {
            (listener != nil ? boundPort : 0, lastBoundPort)
        }

        if runningPort > 0 {
            let alive = await probeHealth(port: runningPort, timeoutSeconds: probeTimeoutSeconds)
            if alive {
                return LoopbackRecoveryResult(port: runningPort, restarted: false, portChanged: false)
            }
            CoreLogger.shared.warn("LoopbackServer", "本地媒体桥探活失败(端口 \(runningPort))，准备重建监听")
            stopListenerPreservingSources()
        }

        let newPort = try await ensureRunning()
        let portChanged = previousPort > 0 && newPort != previousPort
        if portChanged {
            CoreLogger.shared.info("LoopbackServer", "本地媒体桥端口变更: \(previousPort) -> \(newPort)")
        }
        return LoopbackRecoveryResult(port: newPort, restarted: true, portChanged: portChanged)
    }

    private func startWithPreferredPortFallback(preferredPort: UInt16?) async throws -> UInt16 {
        if let preferredPort, preferredPort > 0 {
            for attempt in 0..<3 {
                do {
                    return try await startListener(preferredPort: preferredPort)
                } catch {
                    if attempt < 2 {
                        // NWListener.cancel() closes the underlying socket asynchronously; wait briefly before retrying.
                        try? await Task.sleep(nanoseconds: 80_000_000)
                        continue
                    }
                    CoreLogger.shared.info("LoopbackServer", "复用原端口 \(preferredPort) 失败，回退至随机端口: \(error.localizedDescription)")
                }
            }
        }
        return try await startListener(preferredPort: nil)
    }

    private func startListener(preferredPort: UInt16?) async throws -> UInt16 {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        let targetPort: NWEndpoint.Port = preferredPort.flatMap { NWEndpoint.Port(rawValue: $0) } ?? .any
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: targetPort)

        let newListener = try NWListener(using: params)

        final class OnceResume: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            private let continuation: CheckedContinuation<UInt16, Error>
            init(_ continuation: CheckedContinuation<UInt16, Error>) { self.continuation = continuation }
            func resume(with result: Result<UInt16, Error>) {
                let shouldResume = lock.withLock {
                    if done { return false }
                    done = true
                    return true
                }
                if shouldResume { continuation.resume(with: result) }
            }
        }

        let readyPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let once = OnceResume(continuation)

            newListener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard let self else {
                        newListener.cancel()
                        once.resume(with: .failure(LoopbackServerError.failedToStart("本地媒体服务已释放")))
                        return
                    }
                    if let assigned = newListener.port?.rawValue, assigned > 0 {
                        let replacedListener: NWListener? = self.lock.withLock {
                            let old = (self.listener !== newListener) ? self.listener : nil
                            self.listener = newListener
                            self.boundPort = assigned
                            self.lastBoundPort = assigned
                            return old
                        }
                        replacedListener?.cancel()
                        CoreLogger.shared.info("LoopbackServer", "本地媒体桥已启动: http://127.0.0.1:\(assigned)")
                        once.resume(with: .success(assigned))
                    } else {
                        newListener.cancel()
                        once.resume(with: .failure(LoopbackServerError.failedToStart("未分配有效端口")))
                    }
                case .waiting(let error):
                    // When binding a fixed preferred port that is busy, NWListener may enter .waiting; fail fast to fallback.
                    if preferredPort != nil {
                        newListener.cancel()
                        once.resume(with: .failure(LoopbackServerError.failedToStart(error.localizedDescription)))
                    }
                case .failed(let error):
                    self?.lock.withLock {
                        if self?.listener === newListener {
                            self?.listener = nil
                            self?.boundPort = 0
                        }
                    }
                    CoreLogger.shared.warn("LoopbackServer", "本地媒体桥异常: \(error.localizedDescription)")
                    once.resume(with: .failure(LoopbackServerError.failedToStart(error.localizedDescription)))
                case .cancelled:
                    self?.lock.withLock {
                        if self?.listener === newListener {
                            self?.listener = nil
                            self?.boundPort = 0
                        }
                    }
                    once.resume(with: .failure(LoopbackServerError.failedToStart("监听已取消")))
                default:
                    break
                }
            }

            newListener.newConnectionHandler = { [weak self] connection in
                self?.acceptConnection(connection)
            }

            newListener.start(queue: self.queue)
        }
        return readyPort
    }

    private func probeHealth(port: UInt16, timeoutSeconds: Double) async -> Bool {
        guard let nwPort = NWEndpoint.Port(rawValue: port) else { return false }
        let token = sessionToken
        let clampedTimeout = max(0.05, min(2.0, timeoutSeconds))

        final class OnceBool: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            private var timeoutItem: DispatchWorkItem?
            private let continuation: CheckedContinuation<Bool, Never>
            private let connection: NWConnection

            init(continuation: CheckedContinuation<Bool, Never>, connection: NWConnection) {
                self.continuation = continuation
                self.connection = connection
            }

            func attachTimeout(_ item: DispatchWorkItem) {
                let alreadyDone: Bool = lock.withLock {
                    if done { return true }
                    timeoutItem = item
                    return false
                }
                if alreadyDone {
                    item.cancel()
                }
            }

            func finish(_ ok: Bool) {
                let result: (shouldResume: Bool, itemToCancel: DispatchWorkItem?) = lock.withLock {
                    if done { return (false, nil) }
                    done = true
                    let item = timeoutItem
                    timeoutItem = nil
                    return (true, item)
                }
                if result.shouldResume {
                    result.itemToCancel?.cancel()
                    connection.stateUpdateHandler = nil
                    connection.cancel()
                    continuation.resume(returning: ok)
                }
            }
        }

        return await withCheckedContinuation { continuation in
            let conn = NWConnection(
                host: .ipv4(.loopback),
                port: nwPort,
                using: .tcp
            )
            let once = OnceBool(continuation: continuation, connection: conn)
            let timeoutItem = DispatchWorkItem { [weak once] in
                once?.finish(false)
            }
            once.attachTimeout(timeoutItem)

            let request = Data("HEAD /health/\(token) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nConnection: close\r\n\r\n".utf8)

            conn.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    conn.send(content: request, completion: .contentProcessed { sendError in
                        if sendError != nil {
                            once.finish(false)
                            return
                        }
                        conn.receive(minimumIncompleteLength: 1, maximumLength: 256) { content, _, _, recvError in
                            if recvError != nil {
                                once.finish(false)
                                return
                            }
                            guard let content,
                                  let text = String(data: content, encoding: .utf8),
                                  text.contains("200 OK") else {
                                once.finish(false)
                                return
                            }
                            once.finish(true)
                        }
                    })
                case .waiting, .failed, .cancelled:
                    once.finish(false)
                default:
                    break
                }
            }

            probeQueue.asyncAfter(deadline: .now() + clampedTimeout, execute: timeoutItem)
            conn.start(queue: probeQueue)
        }
    }

    private func stopListenerPreservingSources() {
        let (listenerToStop, conns): (NWListener?, [NWConnection]) = lock.withLock {
            let l = listener
            let c = Array(activeConnections.values)
            listener = nil
            boundPort = 0
            activeConnections.removeAll()
            return (l, c)
        }
        for c in conns { c.cancel() }
        listenerToStop?.cancel()
    }

    public func stop() {
        let (listenerToStop, conns, startTask, healthTask): (NWListener?, [NWConnection], Task<UInt16, Error>?, Task<LoopbackRecoveryResult, Error>?) = lock.withLock {
            let l = listener
            let c = Array(activeConnections.values)
            let st = inFlightStart?.task
            let ht = inFlightHealthCheck?.task
            listener = nil
            boundPort = 0
            inFlightStart = nil
            inFlightHealthCheck = nil
            activeConnections.removeAll()
            return (l, c, st, ht)
        }
        startTask?.cancel()
        healthTask?.cancel()
        for c in conns { c.cancel() }
        listenerToStop?.cancel()
    }

    /// Registers a media byte source and returns its loopback URL suitable for AVPlayer.
    public func register(streamId: String, source: any MediaByteSource) async throws -> URL {
        let assignedPort = try await ensureRunning()
        lock.withLock {
            sources[streamId] = source
            // Keep bounded cache of active streams (enough for current + preloaded standby + recent)
            if sources.count > 12 {
                let overflow = sources.keys.first { $0 != streamId }
                if let key = overflow { sources.removeValue(forKey: key) }
            }
        }
        return URL(string: "http://127.0.0.1:\(assignedPort)/stream/\(sessionToken)/\(streamId).mp4")!
    }

    public func unregister(streamId: String) {
        lock.withLock {
            _ = sources.removeValue(forKey: streamId)
        }
    }

    public func clearAllSources() {
        lock.withLock {
            sources.removeAll()
        }
    }

    // MARK: - HTTP/1.1 Connection Handling

    private func acceptConnection(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        lock.withLock { activeConnections[id] = connection }

        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.readRequestHead(connection: connection, accumulated: Data())
            case .failed, .cancelled:
                self?.removeConnection(id)
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func removeConnection(_ id: ObjectIdentifier) {
        lock.withLock { _ = activeConnections.removeValue(forKey: id) }
    }

    private func readRequestHead(connection: NWConnection, accumulated: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] content, _, isComplete, error in
            guard let self else { return }
            if error != nil {
                connection.cancel()
                return
            }
            var buffer = accumulated
            if let content { buffer.append(content) }
            if buffer.count > 16384 {
                self.sendSimpleResponse(connection: connection, status: "431 Request Header Fields Too Large", body: "Headers too large")
                return
            }
            let delimiter = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
            if let range = buffer.range(of: delimiter) {
                let headerData = buffer.subdata(in: 0..<range.lowerBound)
                self.handleHTTPRequest(connection: connection, headerData: headerData)
                return
            }
            if isComplete {
                connection.cancel()
                return
            }
            self.readRequestHead(connection: connection, accumulated: buffer)
        }
    }

    private func handleHTTPRequest(connection: NWConnection, headerData: Data) {
        guard let text = String(data: headerData, encoding: .utf8) else {
            sendSimpleResponse(connection: connection, status: "400 Bad Request", body: "Invalid request")
            return
        }
        let lines = text.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            sendSimpleResponse(connection: connection, status: "400 Bad Request", body: "Empty request")
            return
        }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else {
            sendSimpleResponse(connection: connection, status: "400 Bad Request", body: "Malformed request line")
            return
        }
        let method = String(parts[0]).uppercased()
        let rawPath = String(parts[1]).split(separator: "?").first.map(String.init) ?? ""

        guard method == "GET" || method == "HEAD" else {
            sendSimpleResponse(connection: connection, status: "405 Method Not Allowed", body: "Method not allowed")
            return
        }

        // Parse headers
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                headers[name] = value
            }
        }

        // Handle /health/<token> liveness probe
        let components = rawPath.split(separator: "/").map(String.init)
        if components.count == 2,
           components[0] == "health",
           constantTimeEqual(components[1], sessionToken) {
            if method == "HEAD" {
                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 2\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                sendAndClose(connection: connection, data: Data(head.utf8))
            } else {
                sendSimpleResponse(connection: connection, status: "200 OK", body: "ok")
            }
            return
        }

        // Validate /stream/<token>/<streamId>.mp4
        guard components.count == 3,
              components[0] == "stream",
              constantTimeEqual(components[1], sessionToken) else {
            sendSimpleResponse(connection: connection, status: "403 Forbidden", body: "Forbidden")
            return
        }

        var streamId = components[2]
        if streamId.hasSuffix(".mp4") {
            streamId = String(streamId.dropLast(4))
        }

        let source: (any MediaByteSource)? = lock.withLock { sources[streamId] }
        guard let mediaSource = source else {
            sendSimpleResponse(connection: connection, status: "404 Not Found", body: "Stream not found")
            return
        }

        let total = mediaSource.totalSize
        guard total > 0 else {
            sendSimpleResponse(connection: connection, status: "404 Not Found", body: "Empty stream")
            return
        }

        // Parse Range header (RFC 7233)
        let start: Int
        let end: Int
        let isPartial: Bool
        if let rangeHeader = headers["range"] {
            guard let parsed = Self.parseByteRange(rangeHeader, total: total) else {
                let resp = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(total)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                sendAndClose(connection: connection, data: Data(resp.utf8))
                return
            }
            start = parsed.start
            end = parsed.end
            isPartial = true
        } else {
            start = 0
            end = total - 1
            isPartial = false
        }

        let contentLength = end - start + 1
        var responseHead = isPartial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n"
        responseHead += "Content-Type: video/mp4\r\n"
        responseHead += "Accept-Ranges: bytes\r\n"
        responseHead += "Content-Length: \(contentLength)\r\n"
        if isPartial {
            responseHead += "Content-Range: bytes \(start)-\(end)/\(total)\r\n"
        }
        responseHead += "Cache-Control: no-store\r\n"
        responseHead += "Connection: close\r\n\r\n"

        if method == "HEAD" {
            sendAndClose(connection: connection, data: Data(responseHead.utf8))
            return
        }

        let streamTask = Task {
            do {
                try await self.sendChunk(connection: connection, data: Data(responseHead.utf8))
                for try await chunk in mediaSource.streamRange(start: start, end: end) {
                    try Task.checkCancellation()
                    if !chunk.isEmpty {
                        try await self.sendChunk(connection: connection, data: chunk)
                    }
                }
                connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                    connection.cancel()
                })
            } catch {
                connection.cancel()
            }
        }

        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled:
                streamTask.cancel()
                self?.removeConnection(ObjectIdentifier(connection))
            default:
                break
            }
        }
    }

    private func sendChunk(connection: NWConnection, data: Data) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume(returning: ())
                }
            })
        }
    }

    private func sendSimpleResponse(connection: NWConnection, status: String, body: String) {
        let bodyData = Data(body.utf8)
        let response = "HTTP/1.1 \(status)\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: \(bodyData.count)\r\nConnection: close\r\n\r\n"
        sendAndClose(connection: connection, data: Data(response.utf8) + bodyData)
    }

    private func sendAndClose(connection: NWConnection, data: Data) {
        connection.send(content: data, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }

    public static func parseByteRange(_ header: String, total: Int) -> (start: Int, end: Int)? {
        let trimmed = header.trimmingCharacters(in: .whitespaces)
        guard trimmed.lowercased().hasPrefix("bytes=") else { return nil }
        let spec = trimmed.dropFirst(6).split(separator: ",").first.map(String.init) ?? ""
        let parts = spec.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let sStr = parts[0].trimmingCharacters(in: .whitespaces)
        let eStr = parts[1].trimmingCharacters(in: .whitespaces)

        if sStr.isEmpty {
            // Suffix range: bytes=-500
            guard let suffixLen = Int(eStr), suffixLen > 0 else { return nil }
            let start = max(0, total - suffixLen)
            return (start, total - 1)
        }
        guard let start = Int(sStr), start >= 0, start < total else { return nil }
        if eStr.isEmpty {
            return (start, total - 1)
        }
        guard let rawEnd = Int(eStr), rawEnd >= start else { return nil }
        return (start, min(rawEnd, total - 1))
    }
}
