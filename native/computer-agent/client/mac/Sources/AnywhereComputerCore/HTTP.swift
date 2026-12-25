import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// A request as the server read it.
public struct HTTPRequest {
    public let method: String
    public let path: String                  // without the query
    public let query: [String: String]
    public let headers: [String: String]     // names in lower case
    public let body: [UInt8]

    public init(method: String, path: String, query: [String: String] = [:], headers: [String: String] = [:],
                body: [UInt8] = []) {
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.body = body
    }
}

/// An answer: a JSON body, bytes of a type, or a stream of chunks written until the writer says to stop or the
/// client goes away.
public enum HTTPResponse {
    case json(Any, status: Int)
    case bytes(contentType: String, [UInt8])
    case stream(contentType: String, (_ write: ([UInt8]) -> Bool) -> Void)

    public static func ok(_ body: Any) -> HTTPResponse {
        .json(body, status: 200)
    }
}

/// A small HTTP/1.1 server on POSIX sockets, one thread a connection, connections kept open between requests (the
/// host asks many small questions a second, and over a tunnel a new connection costs a round trip). It listens on
/// the loopback address only. With a token, every request must carry "Authorization: Bearer <token>".
public final class HTTPServer {
    private let host: String
    private let token: String
    private let handler: (HTTPRequest) -> HTTPResponse
    private var fd: Int32 = -1
    private let lock = NSLock()               // guards stopping and open
    private var stopping = false
    private var open = 0                      // connections being served
    /// Connections open at once (the core keeps a few, plus a stream or two); past it a new one is closed as it comes.
    public var most = 64
    /// How long a connection may send nothing (between requests, or within one) or take nothing (a stream the client
    /// no longer reads): the core opens a new connection after 10 s unused, so one idle this long has been left.
    public var idle = 60.0
    public private(set) var port: UInt16

    public init(host: String = "127.0.0.1", port: UInt16, token: String = "",
                handler: @escaping (HTTPRequest) -> HTTPResponse) {
        self.host = host
        self.port = port
        self.token = token
        self.handler = handler
    }

    /// Bind and listen; the port it got (port 0 asks for any free one).
    @discardableResult
    public func listen() throws -> UInt16 {
        signal(SIGPIPE, SIG_IGN)
        #if canImport(Glibc)
        fd = socket(AF_INET, Int32(SOCK_STREAM.rawValue), 0)
        #else
        fd = socket(AF_INET, SOCK_STREAM, 0)
        #endif
        guard fd >= 0 else {
            throw AgentError.unable("socket: \(String(cString: strerror(errno)))")
        }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        #if canImport(Darwin)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        #endif
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        guard inet_pton(AF_INET, host, &addr.sin_addr) == 1 else {
            throw AgentError.bad("not an IPv4 address: \(host)")
        }
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, posixListen(fd, 64) == 0 else {
            let why = String(cString: strerror(errno))
            close(fd)
            throw AgentError.unable("cannot listen on \(host):\(port): \(why)")
        }
        var got = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &got) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
        }
        port = UInt16(bigEndian: got.sin_port)
        return port
    }

    /// Accept connections until the process ends (or stop()), each on a thread of its own.
    public func serveForever() {
        while true {
            let client = accept(fd, nil, nil)
            if lock.withLock({ stopping }) {
                if client >= 0 {
                    close(client)
                }
                close(fd)
                return
            }
            if client < 0 {
                if errno == EINTR {
                    continue
                }
                return
            }
            let admitted = lock.withLock { () -> Bool in
                guard open < most else {
                    return false
                }
                open += 1
                return true
            }
            guard admitted else {
                close(client)
                continue
            }
            var one: Int32 = 1
            setsockopt(client, Int32(IPPROTO_TCP), TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
            #if canImport(Darwin)
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            #endif
            var wait = timeval()
            wait.tv_sec = Int(idle)
            wait.tv_usec = .init((idle - idle.rounded(.down)) * 1e6)
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
            setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
            let t = Thread { [self] in
                serve(client)
                lock.withLock { open -= 1 }
            }
            t.stackSize = 1 << 20
            t.start()
        }
    }

    /// Serve in the background.
    public func start() {
        let t = Thread { [self] in serveForever() }
        t.start()
    }

    /// Stop taking connections and give the port back (the ones open are served to their end): the waiting accept
    /// is woken by a connection of our own.
    public func stop() {
        lock.withLock { stopping = true }
        #if canImport(Glibc)
        let s = socket(AF_INET, Int32(SOCK_STREAM.rawValue), 0)
        #else
        let s = socket(AF_INET, SOCK_STREAM, 0)
        #endif
        guard s >= 0 else {
            return
        }
        var addr = sockaddr_in()
        #if canImport(Darwin)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        #endif
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        _ = inet_pton(AF_INET, host, &addr.sin_addr)
        _ = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        close(s)
    }

    private func serve(_ client: Int32) {
        defer { close(client) }
        var conn = Connection(fd: client)
        while let req = conn.read() {
            let res: HTTPResponse
            if !token.isEmpty && !same(req.headers["authorization"] ?? "", "Bearer " + token) {
                res = .json(["ok": false, "error": "a token is needed"], status: 401)
            } else {
                res = handler(req)
            }
            let keep = (req.headers["connection"] ?? "").lowercased() != "close"
            switch res {
            case .json(let body, let status):
                guard conn.write(whole(status, "application/json", Wire.encode(body), keep: keep)), keep else {
                    return
                }
            case .bytes(let type, let data):
                guard conn.write(whole(200, type, data, keep: keep)), keep else {
                    return
                }
            case .stream(let type, let produce):
                let head = "HTTP/1.1 200 OK\r\nContent-Type: \(type)\r\nTransfer-Encoding: chunked\r\n"
                    + "Connection: close\r\n\r\n"
                guard conn.write(Array(head.utf8)) else {
                    return
                }
                produce { chunk in
                    chunk.isEmpty || conn.write(Array(String(chunk.count, radix: 16).utf8) + [13, 10] + chunk + [13, 10])
                }
                _ = conn.write(Array("0\r\n\r\n".utf8))
                return
            }
        }
    }
}

/// An answer whose length is known, head and body in one write.
private func whole(_ status: Int, _ type: String, _ data: [UInt8], keep: Bool) -> [UInt8] {
    let head = "HTTP/1.1 \(status) \(reason(status))\r\nContent-Type: \(type)\r\n"
        + "Content-Length: \(data.count)\r\nConnection: \(keep ? "keep-alive" : "close")\r\n\r\n"
    return Array(head.utf8) + data
}

/// The C listen(), which the method of the same name hides inside HTTPServer.
private func posixListen(_ fd: Int32, _ backlog: Int32) -> Int32 {
    listen(fd, backlog)
}

/// Compared in time that does not depend on where they differ.
private func same(_ a: String, _ b: String) -> Bool {
    let x = Array(a.utf8), y = Array(b.utf8)
    var diff = x.count ^ y.count
    for i in 0..<min(x.count, y.count) {
        diff |= Int(x[i] ^ y[i])
    }
    return diff == 0
}

private func reason(_ status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 400: return "Bad Request"
    case 401: return "Unauthorized"
    case 404: return "Not Found"
    case 409: return "Conflict"
    default: return "Error"
    }
}

/// One client connection: requests read one after another, what came after a request kept for the next.
struct Connection {
    let fd: Int32
    private var buffer: [UInt8] = []
    static let largest = 64 << 20       // a body larger than this ends the connection

    init(fd: Int32) {
        self.fd = fd
    }

    private mutating func fill() -> Bool {
        var chunk = [UInt8](repeating: 0, count: 65536)
        let n = chunk.withUnsafeMutableBytes { recv(fd, $0.baseAddress, 65536, 0) }
        if n <= 0 {
            return false
        }
        buffer += chunk[0..<n]
        return true
    }

    mutating func read() -> HTTPRequest? {
        var end: Int?
        while true {
            end = headerEnd()
            if end != nil {
                break
            }
            if buffer.count > 65536 || !fill() {
                return nil
            }
        }
        let head = String(decoding: buffer[0..<end!], as: UTF8.self)
        var lines = head.components(separatedBy: "\r\n")
        let first = lines.removeFirst().split(separator: " ")
        guard first.count >= 2 else {
            return nil
        }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else {
                continue
            }
            headers[line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()] =
                line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = Int(headers["content-length"] ?? "0") ?? 0
        guard length >= 0 && length <= Connection.largest else {
            return nil
        }
        let start = end! + 4
        while buffer.count < start + length {
            if !fill() {
                return nil
            }
        }
        let body = Array(buffer[start..<(start + length)])
        buffer.removeFirst(start + length)
        let target = String(first[1])
        let (path, query) = split(target)
        return HTTPRequest(method: String(first[0]), path: path, query: query, headers: headers, body: body)
    }

    private func headerEnd() -> Int? {
        guard buffer.count >= 4 else {
            return nil
        }
        for i in 0...(buffer.count - 4) where buffer[i] == 13 && buffer[i + 1] == 10 && buffer[i + 2] == 13
            && buffer[i + 3] == 10 {
            return i
        }
        return nil
    }

    func write(_ bytes: [UInt8]) -> Bool {
        var sent = 0
        while sent < bytes.count {
            #if canImport(Glibc)
            let n = bytes.withUnsafeBytes { send(fd, $0.baseAddress! + sent, bytes.count - sent, Int32(MSG_NOSIGNAL)) }
            #else
            let n = bytes.withUnsafeBytes { send(fd, $0.baseAddress! + sent, bytes.count - sent, 0) }
            #endif
            if n <= 0 {
                return false
            }
            sent += n
        }
        return true
    }
}

/// "/observe?format=jpeg&width=1280" as its path and its query, the values percent-decoded.
func split(_ target: String) -> (String, [String: String]) {
    guard let q = target.firstIndex(of: "?") else {
        return (target, [:])
    }
    var query: [String: String] = [:]
    for pair in target[target.index(after: q)...].split(separator: "&") {
        let kv = pair.split(separator: "=", maxSplits: 1)
        let key = String(kv[0]).removingPercentEncoding ?? String(kv[0])
        let value = kv.count > 1 ? (String(kv[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding
                                    ?? String(kv[1])) : ""
        query[key] = value
    }
    return (String(target[..<q]), query)
}
