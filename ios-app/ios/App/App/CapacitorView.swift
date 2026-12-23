import SwiftUI
import Capacitor

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        VFPBridgeViewController()   // 23 Dec 2026 (App Room): Capacitor's controller plus VoiceFirstPlanner's own plugin
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}
