// VFPNativePlugin.swift · VoiceFirstPlanner iOS app (App Room, 23 Dec 2026)
//
// The bridge between the web app (app.voicefirstdayplanner.com, loaded in the app) and the phone.
// In the page: window.Capacitor.Plugins.VFPNative.<method>(...). Every method answers a Promise.
//
//   info()                              { platform: "ios", version, build, appGroup: true|false }
//   inboxPeek()                         { items: [ {id, kind, title?, text, url?, at, source} ] }   (oldest first)
//   inboxAck({ ids: [..] })             removes items the page has added and saved
//   setWidget({ day, focus?, tasks: [{text, done, p?}], total, done })   today's widget; [] tasks is fine
//   clearWidget()                       on sign-out
//   authSession({ url })                Google / Apple sign-in in Apple's secure sign-in sheet; answers { url }
//   storeProducts({ ids: [..] })        { products: [ {id, title, price, type, period?} ] }  (Apple's own words and prices)
//   storePurchase({ id, accountToken }) { status: "success"|"pending"|"cancelled", jws?, transactionId?, originalTransactionId? }
//   storeCurrent()                      { items: [ {jws, transactionId, originalTransactionId, productId} ] }
//   storeFinish({ transactionId })      after the server has given the plan
//   storeManage()                       Apple's "manage subscriptions" sheet
//   storeRefund({ transactionId })      Apple's refund request sheet; { status }
// Events (addListener):
//   "inbox"        something was added by Siri / Shortcuts while the app is open
//   "storeUpdate"  { jws, transactionId, originalTransactionId, productId }: a renewal, a purchase approved later
//                  (Ask to Buy), or a purchase made on another device. The page sends it to the server.

import Foundation
import Capacitor
import WebKit
import StoreKit
import WidgetKit
import AuthenticationServices
import Network
import UIKit

@objc(VFPNativePlugin)
public class VFPNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VFPNativePlugin"
    public let jsName = "VFPNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "info", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "inboxPeek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "inboxAck", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setWidget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearWidget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeProducts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storePurchase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeCurrent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeFinish", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeManage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeRefund", returnType: CAPPluginReturnPromise)
    ]

    /// Sign-in pages the app may open in Apple's sign-in sheet: the planner's own Supabase project only.
    static let authHosts: Set<String> = ["vudqzjdyverpdfpcpakl.supabase.co"]

    private var observers: [NSObjectProtocol] = []
    private var updatesTask: Task<Void, Never>?
    private let auth = VFPAuth()
    private let path = NWPathMonitor()
    private var online = true
    private var lastOfflineRedirect = Date.distantPast

    override public func load() {
        observers.append(NotificationCenter.default.addObserver(forName: .vfpInboxChanged, object: nil, queue: .main) { [weak self] _ in
            self?.notifyListeners("inbox", data: [:])
        })
        // Purchases that arrive outside a tap on Buy: renewals, Ask to Buy approvals, another device.
        updatesTask = Task.detached { [weak self] in
            for await result in Transaction.updates {
                guard let self = self else { return }
                let t = VFPNativePlugin.transaction(of: result)
                let data: [String: Any] = [
                    "jws": result.jwsRepresentation,
                    "transactionId": String(t.id),
                    "originalTransactionId": String(t.originalID),
                    "productId": t.productID
                ]
                // Kept until the page listens, so a renewal that arrives while the page is still loading isn't lost.
                await MainActor.run { self.notifyListeners("storeUpdate", data: data, retainUntilConsumed: true) }
            }
        }
        // Signal back: if the "No signal right now" page is showing, open the planner again.
        path.pathUpdateHandler = { [weak self] p in
            let nowOnline = (p.status == .satisfied)
            DispatchQueue.main.async {
                guard let self = self else { return }
                let cameBack = nowOnline && !self.online
                self.online = nowOnline
                if cameBack { self.openPlannerIfOnOfflinePage() }
            }
        }
        path.start(queue: DispatchQueue(label: "vfp.path"))
    }

    deinit {
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        updatesTask?.cancel()
        path.cancel()
    }

    static func transaction(of result: VerificationResult<Transaction>) -> Transaction {
        switch result {
        case .verified(let t): return t
        case .unverified(let t, _): return t   // the server checks Apple's signature itself and refuses a bad one
        }
    }

    // ------------------------------------------------------------------ the offline page

    /// The bundled offline page's "Try again" (a reload) goes to the planner when there is signal, rather than
    /// reloading the offline page itself. At most once every 5 seconds, so a server that is down can't loop.
    override public func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let bridge = bridge, let url = navigationAction.request.url else { return nil }
        let local = bridge.config.localURL
        guard url.scheme == local.scheme, url.host == local.host,
              navigationAction.navigationType == .reload, online,
              Date().timeIntervalSince(lastOfflineRedirect) > 5 else { return nil }
        lastOfflineRedirect = Date()
        DispatchQueue.main.async { [weak self] in self?.openPlanner() }
        return NSNumber(value: true)
    }

    private func openPlannerIfOnOfflinePage() {
        guard let bridge = bridge, let current = bridge.webView?.url else { return }
        let local = bridge.config.localURL
        if current.scheme == local.scheme && current.host == local.host { openPlanner() }
    }

    private func openPlanner() {
        guard let bridge = bridge else { return }
        _ = bridge.webView?.load(URLRequest(url: bridge.config.serverURL))
    }

    // ------------------------------------------------------------------ info, inbox, widget

    @objc func info(_ call: CAPPluginCall) {
        let b = Bundle.main
        call.resolve([
            "platform": "ios",
            "version": b.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "build": b.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
            "appGroup": UserDefaults(suiteName: VFPShared.appGroup) != nil
        ])
    }

    @objc func inboxPeek(_ call: CAPPluginCall) {
        call.resolve(["items": VFPShared.inbox().map { $0.asDictionary }])
    }

    @objc func inboxAck(_ call: CAPPluginCall) {
        let ids = (call.getArray("ids") ?? []).compactMap { $0 as? String }
        VFPShared.ack(ids: ids)
        call.resolve()
    }

    @objc func setWidget(_ call: CAPPluginCall) {
        let tasks: [VFPShared.SnapshotTask] = (call.getArray("tasks") ?? []).prefix(12).compactMap { v in
            guard let o = v as? JSObject, let text = o["text"] as? String else { return nil }
            return VFPShared.SnapshotTask(text: VFPShared.clip(text, 200), done: (o["done"] as? Bool) ?? false, p: o["p"] as? String)
        }
        let snap = VFPShared.Snapshot(
            day: call.getString("day") ?? VFPShared.todayKey(),
            focus: call.getString("focus").map { VFPShared.clip($0, 300) },
            tasks: tasks,
            total: call.getInt("total") ?? tasks.count,
            done: call.getInt("done") ?? tasks.filter { $0.done }.count,
            updatedAt: Date())
        if VFPShared.writeSnapshot(snap) {
            WidgetCenter.shared.reloadAllTimelines()
            call.resolve()
        } else {
            call.reject("App Group not available", "no_app_group")
        }
    }

    @objc func clearWidget(_ call: CAPPluginCall) {
        VFPShared.clearSnapshot()
        WidgetCenter.shared.reloadAllTimelines()
        call.resolve()
    }

    // ------------------------------------------------------------------ sign-in (Google, Apple) in Apple's sheet

    @objc func authSession(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), url.scheme == "https",
              let host = url.host, VFPNativePlugin.authHosts.contains(host) else {
            call.reject("Not a sign-in address", "bad_url"); return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let window = self.bridge?.viewController?.view.window else {
                call.reject("No window", "no_window"); return
            }
            self.auth.start(url: url, callbackScheme: VFPShared.urlScheme, anchor: window) { callback, error in
                if let callback = callback {
                    call.resolve(["url": callback.absoluteString])
                } else if let e = error as? ASWebAuthenticationSessionError, e.code == .canceledLogin {
                    call.reject("Cancelled", "cancelled")
                } else {
                    call.reject(error?.localizedDescription ?? "Sign-in failed", "failed")
                }
            }
        }
    }

    // ------------------------------------------------------------------ App Store purchases (StoreKit 2)

    @objc func storeProducts(_ call: CAPPluginCall) {
        let ids = (call.getArray("ids") ?? []).compactMap { $0 as? String }
        Task {
            do {
                let products = try await Product.products(for: ids)
                call.resolve(["products": products.map { VFPNativePlugin.describe($0) }])
            } catch {
                call.reject(error.localizedDescription, "store_unavailable")
            }
        }
    }

    static func describe(_ p: Product) -> [String: Any] {
        var d: [String: Any] = ["id": p.id, "title": p.displayName, "price": p.displayPrice]
        switch p.type {
        case .autoRenewable: d["type"] = "subscription"
        case .nonConsumable: d["type"] = "one_time"
        default: d["type"] = "other"
        }
        if let s = p.subscription {
            let unit: String
            switch s.subscriptionPeriod.unit {
            case .day: unit = "day"
            case .week: unit = "week"
            case .month: unit = "month"
            case .year: unit = "year"
            @unknown default: unit = "other"
            }
            d["period"] = ["unit": unit, "value": s.subscriptionPeriod.value]
        }
        return d
    }

    @objc func storePurchase(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty else { call.reject("No product", "bad_product"); return }
        // The member's own account id (a UUID). Apple carries it inside the signed purchase, so the server can
        // check that the purchase belongs to the account that is signed in.
        guard let token = call.getString("accountToken"), let uuid = UUID(uuidString: token) else {
            call.reject("Sign in first", "no_account"); return
        }
        Task {
            do {
                guard let product = try await Product.products(for: [id]).first else {
                    call.reject("Not on sale", "not_found"); return
                }
                let result = try await product.purchase(options: [.appAccountToken(uuid)])
                switch result {
                case .success(let verification):
                    let t = VFPNativePlugin.transaction(of: verification)
                    call.resolve(["status": "success", "jws": verification.jwsRepresentation,
                                  "transactionId": String(t.id), "originalTransactionId": String(t.originalID)])
                case .pending:
                    call.resolve(["status": "pending"])
                case .userCancelled:
                    call.resolve(["status": "cancelled"])
                @unknown default:
                    call.resolve(["status": "cancelled"])
                }
            } catch {
                call.reject(error.localizedDescription, "purchase_failed")
            }
        }
    }

    @objc func storeCurrent(_ call: CAPPluginCall) {
        Task {
            var items: [[String: Any]] = []
            var seen = Set<UInt64>()
            for await r in Transaction.currentEntitlements {
                let t = VFPNativePlugin.transaction(of: r)
                seen.insert(t.id)
                items.append(["jws": r.jwsRepresentation, "transactionId": String(t.id),
                              "originalTransactionId": String(t.originalID), "productId": t.productID])
            }
            for await r in Transaction.unfinished {   // bought, but the plan wasn't confirmed before the app closed
                let t = VFPNativePlugin.transaction(of: r)
                if seen.contains(t.id) { continue }
                items.append(["jws": r.jwsRepresentation, "transactionId": String(t.id),
                              "originalTransactionId": String(t.originalID), "productId": t.productID])
            }
            call.resolve(["items": items])
        }
    }

    @objc func storeFinish(_ call: CAPPluginCall) {
        guard let raw = call.getString("transactionId"), let id = UInt64(raw) else { call.reject("No transaction", "bad_id"); return }
        Task {
            for await r in Transaction.unfinished {
                let t = VFPNativePlugin.transaction(of: r)
                if t.id == id { await t.finish() }
            }
            call.resolve()
        }
    }

    @objc func storeManage(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let scene = self.bridge?.viewController?.view.window?.windowScene else { call.reject("No window", "no_window"); return }
            do { try await AppStore.showManageSubscriptions(in: scene); call.resolve() }
            catch { call.reject(error.localizedDescription, "failed") }
        }
    }

    @objc func storeRefund(_ call: CAPPluginCall) {
        guard let raw = call.getString("transactionId"), let id = UInt64(raw) else { call.reject("No transaction", "bad_id"); return }
        Task { @MainActor in
            guard let scene = self.bridge?.viewController?.view.window?.windowScene else { call.reject("No window", "no_window"); return }
            do {
                let status = try await Transaction.beginRefundRequest(for: id, in: scene)
                call.resolve(["status": status == .success ? "requested" : "cancelled"])
            } catch {
                call.reject(error.localizedDescription, "failed")
            }
        }
    }
}

// Apple's secure sign-in sheet (ASWebAuthenticationSession). Google refuses sign-in inside an app's own web view,
// so sign-in pages open here and come back to vfpapp://auth with the result, which the page then reads.
final class VFPAuth: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private weak var anchor: ASPresentationAnchor?

    func start(url: URL, callbackScheme: String, anchor: ASPresentationAnchor, done: @escaping (URL?, Error?) -> Void) {
        self.anchor = anchor
        let s = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { [weak self] callback, error in
            self?.session = nil
            done(callback, error)
        }
        s.presentationContextProvider = self
        s.prefersEphemeralWebBrowserSession = false
        session = s
        if !s.start() {
            session = nil
            done(nil, NSError(domain: "VFPAuth", code: 1, userInfo: [NSLocalizedDescriptionKey: "Sign-in sheet didn't open"]))
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        return anchor ?? ASPresentationAnchor()
    }
}
