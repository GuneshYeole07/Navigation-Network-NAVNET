import ActivityKit
import Foundation

/// The ride's Live Activity: the next turn on the iPhone lock screen and in the Dynamic Island,
/// like the ongoing notification on Android. The web app works out the words
/// (src/native/lockScreenNav.js), the app starts and updates the activity (LiveActivityPlugin),
/// and the NavNetWidget extension draws it. This file is compiled into both targets.
@available(iOS 16.1, *)
struct NavActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        /// "Turn left in 240 m", "Off route by 180 m · head back to the route", "You've arrived at Lonavala"
        var title: String
        /// "12 km to go · arrive 10:05 · then Chai stop"
        var body: String
        /// SF Symbol for the manoeuvre, e.g. "arrow.turn.up.left"
        var symbol: String
        /// Compact text for the Dynamic Island: "240 m", "12 km", "Arrived"
        var short: String
        var arrived: Bool
    }

    /// The trip's name, fixed for the whole ride.
    var tripName: String
}
