// ShareViewController.swift · VoiceFirstPlanner Share extension (App Room, 23 Dec 2026)
//
// Share text or a link from any app (Safari, Notes, Mail, Messages…) into VoiceFirstPlanner. It lands as a note.
// The sheet is Apple's standard compose sheet: the member can change the words, then taps Add.
// Nothing goes over the network here: the note waits in the App Group inbox (VFPShared) and the app adds it to the
// planner the next time it is open and signed in. So it works with no signal, and no sign-in is kept in the extension.
//
// Words a member sees here are App Room's words, for Management to check.

import UIKit
import Social
import UniformTypeIdentifiers

final class ShareViewController: SLComposeServiceViewController {
    private var sharedURL: URL?
    private var sharedTitle: String?

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "VoiceFirstPlanner"
        placeholder = "Add a note"
        loadAttachments()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.navigationBar.topItem?.rightBarButtonItem?.title = "Add"
    }

    override func isContentValid() -> Bool {
        let words = contentText.trimmingCharacters(in: .whitespacesAndNewlines)
        return !words.isEmpty || sharedURL != nil
    }

    override func didSelectPost() {
        var text = contentText.trimmingCharacters(in: .whitespacesAndNewlines)
        let link = sharedURL?.absoluteString
        if let link = link, !text.contains(link) {
            text = text.isEmpty ? link : text + "\n" + link   // the link sits on its own line, so it taps in the app
        }
        let item = VFPShared.InboxItem(kind: "note", title: sharedTitle, text: text, url: link, source: "share")
        VFPShared.enqueue(item)
        extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
    }

    override func configurationItems() -> [Any]! {
        return []
    }

    /// Finds a web link among what was shared (Safari shares the page's address as a URL, often with its title as text).
    private func loadAttachments() {
        guard let items = extensionContext?.inputItems as? [NSExtensionItem] else { return }
        for item in items {
            if sharedTitle == nil, let t = item.attributedContentText?.string, !t.isEmpty, t != contentText {
                sharedTitle = String(t.prefix(200))
            }
            for provider in item.attachments ?? [] where provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { [weak self] value, _ in
                    guard let url = value as? URL, url.scheme == "https" || url.scheme == "http" else { return }
                    DispatchQueue.main.async {
                        guard let self = self, self.sharedURL == nil else { return }
                        self.sharedURL = url
                        self.validateContent()
                    }
                }
            }
        }
    }
}
