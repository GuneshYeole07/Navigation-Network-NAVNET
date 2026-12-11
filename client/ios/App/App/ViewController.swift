import Capacitor
import UIKit

/// The app's web view (Main.storyboard). Registers NavNet's own native plugins, which live in
/// the app rather than in an npm package.
class ViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(LiveActivityPlugin())
    }
}
