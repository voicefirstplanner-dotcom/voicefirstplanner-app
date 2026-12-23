// VFPWidget.swift · VoiceFirstPlanner Home Screen and Lock Screen widget (App Room, 23 Dec 2026)
//
// Today's focus and tasks, from the snapshot the app writes each time the planner changes (VFPShared).
// The widget never goes on the network and holds no sign-in. A tap opens the app (vfpapp://today).
// Sizes: small, medium and large on the Home Screen (iPhone and iPad), and the rectangular Lock Screen widget.
//
// Words a member sees here are App Room's words, for Management to check.

import WidgetKit
import SwiftUI

struct VFPEntry: TimelineEntry {
    let date: Date
    let snapshot: VFPShared.Snapshot?
}

struct VFPProvider: TimelineProvider {
    func placeholder(in context: Context) -> VFPEntry {
        VFPEntry(date: Date(), snapshot: VFPShared.Snapshot(
            day: VFPShared.todayKey(), focus: "Finish the porch steps",
            tasks: [.init(text: "Call the plumber", done: true, p: "A"),
                    .init(text: "Pick up paint, $86.45", done: false, p: "A"),
                    .init(text: "Book the dentist", done: false, p: "B")],
            total: 3, done: 1, updatedAt: Date()))
    }

    func getSnapshot(in context: Context, completion: @escaping (VFPEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : VFPEntry(date: Date(), snapshot: VFPShared.readSnapshot()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<VFPEntry>) -> Void) {
        let now = Date()
        let entry = VFPEntry(date: now, snapshot: VFPShared.readSnapshot())
        // A fresh look just after midnight, so yesterday's list isn't shown as today's.
        let cal = Calendar.current
        let nextMidnight = cal.date(byAdding: .day, value: 1, to: cal.startOfDay(for: now)) ?? now.addingTimeInterval(3600)
        let next = min(nextMidnight.addingTimeInterval(60), now.addingTimeInterval(4 * 3600))
        completion(Timeline(entries: [entry, VFPEntry(date: next, snapshot: entry.snapshot)], policy: .after(next)))
    }
}

struct VFPWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: VFPEntry

    private var today: VFPShared.Snapshot? {
        guard let s = entry.snapshot, s.day == VFPShared.todayKey(entry.date) else { return nil }
        return s
    }

    private var maxTasks: Int {
        switch family {
        case .systemSmall: return 3
        case .systemMedium: return 4
        case .systemLarge: return 10
        case .accessoryRectangular: return 2
        default: return 3
        }
    }

    var body: some View {
        content
            .widgetURL(URL(string: "\(VFPShared.urlScheme)://today"))
            .vfpWidgetBackground(onLockScreen: family == .accessoryRectangular)
    }

    @ViewBuilder private var content: some View {
        if family == .accessoryRectangular {
            lockScreen
        } else {
            homeScreen
        }
    }

    private var lockScreen: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let s = today {
                Text(s.focus ?? "Today").font(.headline).lineLimit(1)
                ForEach(Array(s.tasks.filter { !$0.done }.prefix(maxTasks).enumerated()), id: \.offset) { _, t in
                    Text("• " + t.text).font(.caption).lineLimit(1)
                }
                if s.tasks.allSatisfy({ $0.done }) {
                    Text(s.total == 0 ? "Nothing planned yet" : "All done").font(.caption)
                }
            } else {
                Text("VoiceFirstPlanner").font(.headline)
                Text("Open the app to see today").font(.caption).lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var homeScreen: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Today").font(.system(size: 13, weight: .semibold)).foregroundColor(VFPColors.navy)
                Spacer()
                if let s = today, s.total > 0 {
                    Text("\(s.done)/\(s.total)").font(.system(size: 12, weight: .medium)).foregroundColor(.secondary)
                }
            }
            if let s = today {
                if let focus = s.focus, !focus.isEmpty {
                    Text(focus).font(.system(size: family == .systemSmall ? 14 : 15, weight: .semibold))
                        .foregroundColor(.primary).lineLimit(2)
                }
                if s.tasks.isEmpty {
                    Text("Nothing planned yet").font(.system(size: 13)).foregroundColor(.secondary)
                } else {
                    ForEach(Array(s.tasks.prefix(maxTasks).enumerated()), id: \.offset) { _, t in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Image(systemName: t.done ? "checkmark.circle.fill" : "circle")
                                .font(.system(size: 11)).foregroundColor(t.done ? VFPColors.navy : .secondary)
                            Text(t.text).font(.system(size: 13)).lineLimit(1)
                                .strikethrough(t.done).foregroundColor(t.done ? .secondary : .primary)
                        }
                    }
                }
            } else {
                Text("Open VoiceFirstPlanner to see today").font(.system(size: 13)).foregroundColor(.secondary)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

enum VFPColors {
    static let navy = Color(red: 12 / 255, green: 68 / 255, blue: 124 / 255)      // #0C447C, the app's theme colour
    static let paper = Color(red: 240 / 255, green: 245 / 255, blue: 251 / 255)   // #F0F5FB, the app's background
}

extension View {
    /// The app's paper colour behind the Home Screen widget; nothing behind the Lock Screen one (iOS draws that).
    @ViewBuilder func vfpWidgetBackground(onLockScreen: Bool) -> some View {
        if #available(iOSApplicationExtension 17.0, *) {
            self.containerBackground(for: .widget) { onLockScreen ? Color.clear : VFPColors.paper }
        } else if onLockScreen {
            self
        } else {
            self.padding().background(VFPColors.paper)
        }
    }
}

struct VFPTodayWidget: Widget {
    let kind = "VFPToday"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: VFPProvider()) { entry in
            VFPWidgetView(entry: entry)
        }
        .configurationDisplayName("Today")
        .description("Today's focus and tasks from VoiceFirstPlanner.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

@main
struct VFPWidgets: WidgetBundle {
    var body: some Widget {
        VFPTodayWidget()
    }
}
