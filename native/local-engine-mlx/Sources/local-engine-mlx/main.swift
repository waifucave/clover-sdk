// `local-engine-mlx --model <folder> --port <n> [--ctx-size n] [--temp t] [--top-k n] [--top-p p] [--min-p p] [--repeat-penalty r]`
//
// The part of `llama-server` the runtime uses, over MLX (`packages/provider-runtime/src/local-engine/engine.ts` starts either one the same way):
//   GET  /health                 200 once the model is loaded, 503 while it loads
//   GET  /props                  200 with the key: how the runtime knows a leftover process as its own
//   POST /v1/chat/completions    OpenAI's chat request (text, pictures as data: addresses, tools), answered as a stream of its chunks
// The key is LLAMA_API_KEY, from the environment, asked of everything but /health. Loopback only. One answer is made at a time, in the order asked.
// A caller that goes away stops its answer; the host that started it going ends it. Nothing asked or answered is written anywhere.
import CoreImage
import Darwin
import Foundation
import MLX
import MLXHuggingFace
import MLXLLM
import MLXLMCommon
import MLXVLM
import Tokenizers

setvbuf(stdout, nil, _IOLBF, 0)
signal(SIGPIPE, SIG_IGN)

func option(_ name: String) -> String? {
    guard let i = CommandLine.arguments.firstIndex(of: name), i + 1 < CommandLine.arguments.count else { return nil }
    return CommandLine.arguments[i + 1]
}
func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data("error: \(text)\n".utf8))
    exit(1)
}

let usage = "usage: local-engine-mlx --model <folder> --port <n>"
let folder: String = option("--model") ?? { fail(usage) }()
let port: UInt16 = option("--port").flatMap(UInt16.init) ?? { fail(usage) }()
let key = ProcessInfo.processInfo.environment["LLAMA_API_KEY"] ?? ""
let contextTokens = option("--ctx-size").flatMap(Int.init) ?? 16_384
let number = { (name: String) -> Float? in option(name).flatMap(Float.init) }

// MARK: the model

/// The loaded model, and the line its answers wait in.
actor Engine {
    private var container: ModelContainer?
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    var ready: Bool { container != nil }
    func load() async throws {
        container = try await loadModelContainer(from: URL(fileURLWithPath: folder), using: #huggingFaceTokenizerLoader())
    }
    func take() async -> ModelContainer? {
        if busy { await withCheckedContinuation { waiting.append($0) } } else { busy = true }
        return container
    }
    func give() {
        if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume() }
    }
}
let engine = Engine()

// MARK: one connection

typealias Object = [String: Any]

final class Connection: @unchecked Sendable {
    let fd: Int32
    init(_ fd: Int32) { self.fd = fd }

    /// The request's head and body; nil when the caller sent none.
    func read() -> (method: String, path: String, headers: [String: String], body: Data)? {
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 65_536)
        let end = Data("\r\n\r\n".utf8)
        while data.range(of: end) == nil {
            let n = recv(fd, &buffer, buffer.count, 0)
            if n <= 0 || data.count > 65_536 { return nil }
            data.append(contentsOf: buffer[0..<n])
        }
        let split = data.range(of: end)!
        let lines = String(decoding: data[..<split.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let first = lines[0].split(separator: " ")
        guard first.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        var body = Data(data[split.upperBound...])
        if headers["transfer-encoding"]?.lowercased() == "chunked" {
            guard let whole = chunked(from: body, &buffer) else { return nil }
            body = whole
        } else {
            let length = Int(headers["content-length"] ?? "0") ?? 0
            guard length <= 64 * 1024 * 1024 else { return nil }
            while body.count < length {
                let n = recv(fd, &buffer, buffer.count, 0)
                if n <= 0 { return nil }
                body.append(contentsOf: buffer[0..<n])
            }
        }
        return (String(first[0]), String(first[1]), headers, body)
    }

    private func chunked(from start: Data, _ buffer: inout [UInt8]) -> Data? {
        var raw = start
        var out = Data()
        let newline = Data("\r\n".utf8)
        func more() -> Bool {
            let n = recv(fd, &buffer, buffer.count, 0)
            if n <= 0 { return false }
            raw.append(contentsOf: buffer[0..<n])
            return true
        }
        while out.count <= 64 * 1024 * 1024 {
            while raw.range(of: newline) == nil { if !more() { return nil } }
            let line = raw.range(of: newline)!
            guard let size = Int(String(decoding: raw[raw.startIndex..<line.lowerBound], as: UTF8.self).split(separator: ";").first.map(String.init) ?? "", radix: 16) else { return nil }
            raw = Data(raw[line.upperBound...])
            while raw.count < size + 2 { if !more() { return nil } }
            if size == 0 { return out }
            out.append(raw.prefix(size))
            raw = Data(raw.dropFirst(size + 2))
        }
        return nil
    }

    @discardableResult
    func write(_ text: String) -> Bool {
        var left = Array(text.utf8)[...]
        while !left.isEmpty {
            let n = left.withUnsafeBytes { send(fd, $0.baseAddress, $0.count, 0) }
            if n <= 0 { return false }
            left = left.dropFirst(n)
        }
        return true
    }
    func answer(_ status: String, _ value: Object) {
        let body = json(value)
        write("HTTP/1.1 \(status)\r\ncontent-type: application/json\r\ncontent-length: \(body.utf8.count)\r\nconnection: close\r\n\r\n\(body)")
    }
    func event(_ value: Object) -> Bool { write("data: \(json(value))\n\n") }
    /// Whether the caller has gone (it closed its side: it sends nothing more after its request).
    var gone: Bool {
        var byte: UInt8 = 0
        let n = recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
        return n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)
    }
}

func json(_ value: Any) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes]) else { return "{}" }
    return String(decoding: data, as: UTF8.self)
}
struct Refused: Error { let status: String; let type: String; let message: String; var extra: Object = [:] }

/// JSON as the chat template takes it.
func sendable(_ value: Any) -> any Sendable {
    switch value {
    case let v as String: return v
    case let v as NSNumber:
        if CFGetTypeID(v) == CFBooleanGetTypeID() { return v.boolValue }
        if CFNumberIsFloatType(v) { return v.doubleValue }
        return v.intValue
    case let v as [Any]: return v.map { sendable($0) }
    case let v as Object: return v.mapValues { sendable($0) }
    default: return ""
    }
}

// MARK: a request, as the model takes it

func content(_ value: Any?) throws -> (text: String, images: [UserInput.Image]) {
    if let text = value as? String { return (text, []) }
    var text: [String] = []
    var images: [UserInput.Image] = []
    for part in value as? [Object] ?? [] {
        if let t = part["text"] as? String { text.append(t) }
        if let url = (part["image_url"] as? Object)?["url"] as? String {
            guard url.hasPrefix("data:"), let comma = url.firstIndex(of: ","), let data = Data(base64Encoded: String(url[url.index(after: comma)...])),
                let image = CIImage(data: data, options: [.applyOrientationProperty: true])
            else { throw Refused(status: "400 Bad Request", type: "invalid_request_error", message: "the picture isn't one that can be read") }
            images.append(UserInput.Image(source: .ciImage(image)))
        }
    }
    return (text.joined(separator: "\n"), images)
}

func conversation(_ request: Object) throws -> [Chat.Message] {
    var names: [String: String] = [:]
    return try (request["messages"] as? [Object] ?? []).map { message in
        let said = try content(message["content"])
        switch message["role"] as? String {
        case "system", "developer": return .system(said.text)
        case "assistant":
            let calls: [ToolCall] = (message["tool_calls"] as? [Object] ?? []).compactMap { call in
                guard let function = call["function"] as? Object, let name = function["name"] as? String else { return nil }
                let given = (function["arguments"] as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? Object ?? [:]
                let id = call["id"] as? String
                if let id { names[id] = name }
                return ToolCall(function: .init(name: name, arguments: given.mapValues { JSONValue.from($0) }), id: id)
            }
            return .assistant(said.text, toolCalls: calls.isEmpty ? nil : calls)
        case "tool":
            let id = message["tool_call_id"] as? String
            return .tool(said.text, id: id, name: id.flatMap { names[$0] })
        default: return .user(said.text, images: said.images)
        }
    }
}

func complete(_ connection: Connection, _ request: Object) async throws {
    let tools = (request["tools"] as? [Object])?.compactMap { sendable($0) as? [String: any Sendable] }
    let input = UserInput(chat: try conversation(request), tools: tools?.isEmpty == false ? tools : nil, additionalContext: ["enable_thinking": false])
    guard let container = await engine.take() else { throw Refused(status: "503 Service Unavailable", type: "unavailable_error", message: "Loading model") }
    defer { Task { await engine.give() } }
    if connection.gone { return }
    let prepared = try await container.prepare(input: input)
    let asked = prepared.text.tokens.size
    guard asked < contextTokens else {
        throw Refused(status: "400 Bad Request", type: "exceed_context_size_error", message: "request (\(asked) tokens) exceeds the available context size (\(contextTokens) tokens), try increasing it",
            extra: ["n_prompt_tokens": asked, "n_ctx": contextTokens])
    }
    let most = (request["max_tokens"] as? Int) ?? (request["max_completion_tokens"] as? Int) ?? contextTokens
    let parameters = GenerateParameters(
        maxTokens: min(most, contextTokens - asked), temperature: number("--temp") ?? 0.1, topP: number("--top-p") ?? 1, topK: option("--top-k").flatMap(Int.init) ?? 50,
        minP: number("--min-p") ?? 0, repetitionPenalty: number("--repeat-penalty").flatMap { $0 == 1 ? nil : $0 }, repetitionContextSize: 64)
    let id = "chatcmpl-\(UUID().uuidString)"
    let chunk = { (delta: Object, finish: String?) -> Object in
        ["id": id, "object": "chat.completion.chunk", "choices": [["index": 0, "delta": delta, "finish_reason": finish ?? NSNull()] as Object]]
    }
    guard connection.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nconnection: close\r\n\r\n"), connection.event(chunk(["role": "assistant"], nil)) else { return }
    var calls = 0
    var finish = "stop"
    var usage: Object = [:]
    generation: for await piece in try await container.generate(input: prepared, parameters: parameters, tools: tools) {
        var open = true
        switch piece {
        case .chunk(let text): open = text.isEmpty || connection.event(chunk(["content": text], nil))
        case .toolCall(let call):
            let arguments = (try? JSONEncoder().encode(call.function.arguments)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            open = connection.event(chunk(["tool_calls": [["index": calls, "id": "call_\(UUID().uuidString.prefix(12))", "type": "function", "function": ["name": call.function.name, "arguments": arguments]] as Object]], nil))
            calls += 1
        case .info(let info):
            if case .length = info.stopReason { finish = "length" }
            usage = ["prompt_tokens": info.promptTokenCount, "completion_tokens": info.generationTokenCount, "total_tokens": info.promptTokenCount + info.generationTokenCount,
                "prompt_tokens_details": ["cached_tokens": 0]]
        default: break
        }
        if !open || connection.gone { break generation }
    }
    _ = connection.event(chunk([:], calls > 0 ? "tool_calls" : finish))
    _ = connection.event(["id": id, "object": "chat.completion.chunk", "choices": [] as [Any], "usage": usage])
    connection.write("data: [DONE]\n\n")
}

func serve(_ connection: Connection) async {
    defer { close(connection.fd) }
    guard let request = connection.read() else { return }
    let ready = await engine.ready
    if request.path == "/health" { return connection.answer(ready ? "200 OK" : "503 Service Unavailable", ["status": ready ? "ok" : "loading model"]) }
    guard !key.isEmpty, request.headers["authorization"] == "Bearer \(key)" else {
        return connection.answer("401 Unauthorized", ["error": ["code": 401, "message": "Invalid API Key", "type": "authentication_error"] as Object])
    }
    if request.path == "/props" { return connection.answer("200 OK", ["model_path": folder, "n_ctx": contextTokens]) }
    guard request.method == "POST", request.path == "/v1/chat/completions" else {
        return connection.answer("404 Not Found", ["error": ["code": 404, "message": "File Not Found", "type": "not_found_error"] as Object])
    }
    do {
        guard let body = try JSONSerialization.jsonObject(with: request.body) as? Object else { throw Refused(status: "400 Bad Request", type: "invalid_request_error", message: "the request isn't a JSON object") }
        try await complete(connection, body)
    } catch let no as Refused {
        connection.answer(no.status, ["error": (["code": Int(no.status.prefix(3)) ?? 400, "message": no.message, "type": no.type] as Object).merging(no.extra) { a, _ in a }])
    } catch {
        connection.answer("500 Internal Server Error", ["error": ["code": 500, "message": "\(error)", "type": "server_error"] as Object])
    }
}

// MARK: the door

let listener = socket(AF_INET, SOCK_STREAM, 0)
var yes: Int32 = 1
setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
var address = sockaddr_in()
address.sin_family = sa_family_t(AF_INET)
address.sin_port = port.bigEndian
address.sin_addr.s_addr = inet_addr("127.0.0.1")
let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
guard bound == 0, listen(listener, 16) == 0 else { fail("couldn't listen on port \(port)") }

// A freed buffer is handed back rather than kept: the memory a person sees in use is the model's.
MLX.Memory.cacheLimit = 256 * 1024 * 1024

Task {
    do { try await engine.load() } catch { fail("the model wasn't loaded: \(error)") }
}
// The host that started it is gone: so is this, and the memory with it.
let host = getppid()
Thread.detachNewThread {
    while getppid() == host { sleep(10) }
    exit(0)
}
Thread.detachNewThread {
    while true {
        let fd = accept(listener, nil, nil)
        if fd < 0 { continue }
        // Reading a request blocks: on a thread of its own, never one of the model's.
        Thread.detachNewThread { Task.detached { await serve(Connection(fd)) } }
    }
}
dispatchMain()
