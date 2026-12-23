// VFPBridgeViewController.swift · VoiceFirstPlanner iOS app (App Room, 23 Dec 2026)
//
// Capacitor's own view controller, plus VoiceFirstPlanner's native plugin (VFPNativePlugin).
// Everything else (loading app.voicefirstdayplanner.com, links opening the phone's own apps, the offline page)
// is set in capacitor.config.json and handled by Capacitor:
//  - tel:, mailto:, maps.apple.com and every address outside app.voicefirstdayplanner.com open in the phone's own
//    app (Phone, Mail, Maps, Safari), and links that open a new tab do the same (WebViewDelegationHandler).
//  - With no signal, the bundled offline page (offline.html, the same file the website serves) is shown.

import UIKit
import Capacitor

class VFPBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(VFPNativePlugin())
    }
}
