// VFPShared.swift · VoiceFirstPlanner iOS app (App Room, 23 Dec 2026)
//
// The one place the app, the Share extension and the widget meet: the App Group container.
// Compiled into all three targets (App, ShareExtension, VFPWidget).
//
//  - The inbox: words shared into VoiceFirstPlanner from another app, or said to Siri / Shortcuts, wait here until
//    the app is next open and signed in. The page takes them (peek), adds each one to the planner, saves, and only
//    then clears them (ack). Nothing is lost if the app is closed half way. Works with no signal.
//  - The widget snapshot: today's focus and tasks, written by the app each time the planner changes, read by the widget.
//
// Foundation only: no UIKit, so every target can use it.

import Foundation

public enum VFPShared {
    /// The App Group. It must be ticked under Signing & Capabilities › App Groups on all three targets.
    public static let appGroup = "group.com.voicefirstdayplanner.app"
    /// The app's own link scheme (Info.plist › URL Types). Used by the widget ("open today") and sign-in returns.
    public static let urlScheme = "vfpapp"

    static var defaults: UserDefaults? { UserDefaults(suiteName: appGroup) }

    static let inboxKey = "vfp.inbox.v1"
    static let snapshotKey = "vfp.widget.snapshot.v1"
    static let maxInbox = 200          // oldest dropped beyond this
    static let maxText = 4000          // the same limit the app uses for a task's details

    // ------------------------------------------------------------------ the inbox

    public struct InboxItem: Codable, Equatable {
        public var id: String          // a UUID string
        public var kind: String        // "note" or "task"
        public var title: String?
        public var text: String
        public var url: String?
        public var at: Date
        public var source: String      // "share" or "siri"

        public init(kind: String, title: String?, text: String, url: String?, source: String) {
            self.id = UUID().uuidString
            self.kind = (kind == "task") ? "task" : "note"
            self.title = title.map { VFPShared.clip($0, 200) }
            self.text = VFPShared.clip(text, VFPShared.maxText)
            self.url = url.map { VFPShared.clip($0, 2000) }
            self.at = Date()
            self.source = (source == "siri") ? "siri" : "share"
        }

        public var asDictionary: [String: Any] {
            var d: [String: Any] = ["id": id, "kind": kind, "text": text, "source": source,
                                    "at": ISO8601DateFormatter().string(from: at)]
            if let title = title { d["title"] = title }
            if let url = url { d["url"] = url }
            return d
        }
    }

    static func clip(_ s: String, _ n: Int) -> String {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.count > n ? String(t.prefix(n)) : t
    }

    private static func coder() -> (JSONEncoder, JSONDecoder) {
        let e = JSONEncoder(); e.dateEncodingStrategy = .iso8601
        let d = JSONDecoder(); d.dateDecodingStrategy = .iso8601
        return (e, d)
    }

    /// Everything waiting, oldest first.
    public static func inbox() -> [InboxItem] {
        guard let data = defaults?.data(forKey: inboxKey) else { return [] }
        return (try? coder().1.decode([InboxItem].self, from: data)) ?? []
    }

    /// Adds one item. Returns false if the App Group isn't available (not set up in Xcode) or the words are empty.
    @discardableResult
    public static func enqueue(_ item: InboxItem) -> Bool {
        guard let defaults = defaults else { return false }
        if item.text.isEmpty && (item.url ?? "").isEmpty { return false }
        var all = inbox()
        all.append(item)
        if all.count > maxInbox { all.removeFirst(all.count - maxInbox) }
        guard let data = try? coder().0.encode(all) else { return false }
        defaults.set(data, forKey: inboxKey)
        return true
    }

    /// Removes the items the page has added to the planner and saved.
    public static func ack(ids: [String]) {
        guard let defaults = defaults else { return }
        let gone = Set(ids)
        let left = inbox().filter { !gone.contains($0.id) }
        if let data = try? coder().0.encode(left) { defaults.set(data, forKey: inboxKey) }
    }

    // ------------------------------------------------------------------ the widget snapshot

    public struct SnapshotTask: Codable, Equatable {
        public var text: String
        public var done: Bool
        public var p: String?          // priority letter (A, B, C) as the planner keeps it
    }

    public struct Snapshot: Codable, Equatable {
        public var day: String         // the member's own date, "2026-12-23"
        public var focus: String?
        public var tasks: [SnapshotTask]
        public var total: Int
        public var done: Int
        public var updatedAt: Date
    }

    public static func writeSnapshot(_ s: Snapshot) -> Bool {
        guard let defaults = defaults, let data = try? coder().0.encode(s) else { return false }
        defaults.set(data, forKey: snapshotKey)
        return true
    }

    public static func readSnapshot() -> Snapshot? {
        guard let data = defaults?.data(forKey: snapshotKey) else { return nil }
        return try? coder().1.decode(Snapshot.self, from: data)
    }

    /// Signed out: the widget goes back to its empty state, so nothing of the member's stays on the Home Screen.
    public static func clearSnapshot() {
        defaults?.removeObject(forKey: snapshotKey)
    }

    /// Today's date on this device, in the same "yyyy-MM-dd" form the snapshot uses.
    public static func todayKey(_ date: Date = Date()) -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone.current
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: date)
    }
}

extension Notification.Name {
    /// Posted in the app's own process when Siri / Shortcuts adds to the inbox while the app is running.
    public static let vfpInboxChanged = Notification.Name("vfp.inbox.changed")
}
