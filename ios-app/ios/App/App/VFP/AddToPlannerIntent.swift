// AddToPlannerIntent.swift · VoiceFirstPlanner iOS app (App Room, 23 Dec 2026)
//
// "Add to my planner" from Siri, Shortcuts and Spotlight (App Intents, iOS 16+). Works with no signal and without
// opening the app: the words wait in the App Group inbox (VFPShared) and are added to the planner, as a task or a note,
// the next time the app is open and signed in.
//
// Words a member sees or hears here are App Room's words, for Management to check (delivery note, "Words").

import AppIntents
import Foundation

enum VFPAddKind: String, AppEnum {
    case task
    case note

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Kind"
    static var caseDisplayRepresentations: [VFPAddKind: DisplayRepresentation] = [
        .task: "Task",
        .note: "Note"
    ]
}

struct AddToPlannerIntent: AppIntent {
    static var title: LocalizedStringResource = "Add to my planner"
    static var description = IntentDescription("Adds a task or a note to VoiceFirstPlanner.")
    static var openAppWhenRun: Bool = false

    @Parameter(title: "What to add", requestValueDialog: "What do you want to add?")
    var text: String

    @Parameter(title: "As", default: .task)
    var kind: VFPAddKind

    static var parameterSummary: some ParameterSummary {
        Summary("Add \(\.$text) as a \(\.$kind)")
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else {
            return .result(dialog: "There was nothing to add.")
        }
        let item = VFPShared.InboxItem(kind: kind.rawValue, title: nil, text: words, url: nil, source: "siri")
        guard VFPShared.enqueue(item) else {
            return .result(dialog: "That couldn't be added. Please try again in the app.")
        }
        await MainActor.run { NotificationCenter.default.post(name: .vfpInboxChanged, object: nil) }
        if kind == .task {
            return .result(dialog: "Added to your planner as a task.")
        }
        return .result(dialog: "Added to your planner as a note.")
    }
}

struct VFPShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AddToPlannerIntent(),
            phrases: [
                "Add to my planner in \(.applicationName)",
                "Add a task in \(.applicationName)",
                "Add to \(.applicationName)"
            ],
            shortTitle: "Add to my planner",
            systemImageName: "plus.circle"
        )
    }
}
