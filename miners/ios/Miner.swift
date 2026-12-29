import UIKit
import WebKit

// The bundled page handles offline jobs. Optional pairing uses loopback only.
@main
final class MinerApp: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let screen = MinerScreen()

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let main = UIWindow(frame: UIScreen.main.bounds)
        main.rootViewController = screen
        main.makeKeyAndVisible()
        window = main
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        screen.stop()
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        screen.stop()
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        screen.thermalStatus()
    }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class MinerScreen: UIViewController, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private var browser: WKWebView?
    private var page: URL?
    private var requestID: Int?
    private var transfer: Task<Void, Never>?
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 8
        config.connectionProxyDictionary = [:]
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.032, green: 0.056, blue: 0.11, alpha: 1)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "proofRelay")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.translatesAutoresizingMaskIntoConstraints = false
        web.isOpaque = false
        web.backgroundColor = view.backgroundColor
        web.scrollView.contentInsetAdjustmentBehavior = .never
        view.addSubview(web)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            web.topAnchor.constraint(equalTo: safe.topAnchor),
            web.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        browser = web
        NotificationCenter.default.addObserver(self, selector: #selector(thermalUpdated(_:)),
            name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
        guard let file = Bundle.main.url(forResource: "phone", withExtension: "html") else {
            let label = UILabel(frame: view.bounds)
            label.textColor = .white
            label.numberOfLines = 0
            label.textAlignment = .center
            label.text = "DEVICE MINER MISSING. REBUILD WITH PHONE.HTML IN BUNDLE RESOURCES."
            view.addSubview(label)
            return
        }
        page = file
        web.loadFileURL(file, allowingReadAccessTo: file)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let requested = action.request.url
        let local = requested?.isFileURL == true && requested?.standardizedFileURL == page?.standardizedFileURL
        decisionHandler(local && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
    }

    func stop() {
        transfer?.cancel()
        transfer = nil
        requestID = nil
        browser?.evaluateJavaScript("window.stopOthWork && window.stopOthWork()", completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.webView === browser, page != nil,
              browser?.url?.standardizedFileURL == page?.standardizedFileURL,
              let args = message.body as? [String: Any] else { replyHandler(nil, "Blocked"); return }
        if let cancel = args["cancel"] as? Int {
            if requestID == cancel { transfer?.cancel(); transfer = nil; requestID = nil }
            replyHandler(true, nil)
            return
        }
        struct Proof: Codable {
            let token: String
            let nonce, epoch: Int?
            let solution: UInt32?
        }
        guard UIApplication.shared.applicationState == .active, transfer == nil,
              let id = args["id"] as? Int, id > 0,
              let port = args["port"] as? Int, (1024...65535).contains(port),
              let body = args["body"] as? String, body.utf8.count <= 512,
              let value = try? JSONDecoder().decode(Proof.self, from: Data(body.utf8)),
              value.token.utf8.count == 64, value.token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              (value.nonce == nil && value.epoch == nil && value.solution == nil) ||
              ((value.nonce ?? 0) > 0 && (value.epoch ?? -1) >= 0 && value.solution != nil),
              let encoded = try? JSONEncoder().encode(value),
              let url = URL(string: "http://127.0.0.1:\(port)/api/mining/worker") else {
            replyHandler(nil, "Invalid local request")
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = encoded
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        requestID = id
        transfer = Task { @MainActor in
            defer { if requestID == id { transfer = nil; requestID = nil } }
            do {
                let (bytes, response) = try await session.bytes(for: request)
                guard let http = response as? HTTPURLResponse, !(300...399).contains(http.statusCode) else {
                    throw URLError(.badServerResponse)
                }
                var data = Data()
                for try await byte in bytes {
                    guard data.count < 4096 else { throw URLError(.dataLengthExceedsMaximum) }
                    data.append(byte)
                }
                try Task.checkCancellation()
                replyHandler(["code": http.statusCode, "text": String(decoding: data, as: UTF8.self)], nil)
            } catch { replyHandler(nil, "Local relay unavailable") }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        thermalStatus()
    }
    @objc private func thermalUpdated(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in self?.thermalStatus() }
    }
    func thermalStatus() {
        let state: String
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: state = "nominal"
        case .fair: state = "warm"
        case .serious, .critical: state = "hot"
        @unknown default: state = "hot"
        }
        browser?.evaluateJavaScript("window.othThermal && window.othThermal('\(state)')", completionHandler: nil)
    }
}
