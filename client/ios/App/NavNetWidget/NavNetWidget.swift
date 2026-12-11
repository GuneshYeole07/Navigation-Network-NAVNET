import ActivityKit
import SwiftUI
import WidgetKit

/// The app's widget extension. It only draws the ride's Live Activity: the next turn on the
/// lock screen and in the Dynamic Island. The app starts and updates it (LiveActivityPlugin.swift)
/// with words worked out by the web app (src/native/lockScreenNav.js).
@main
struct NavNetWidgets: WidgetBundle {
    var body: some Widget {
        RideActivityWidget()
    }
}

extension Color {
    static let navnetGreen = Color(red: 14 / 255, green: 107 / 255, blue: 78 / 255)
    static let navnetYellow = Color(red: 242 / 255, green: 183 / 255, blue: 5 / 255)
}

struct RideActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: NavActivityAttributes.self) { context in
            RideLockScreenView(context: context)
                .activityBackgroundTint(.navnetGreen)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: context.state.symbol)
                        .font(.system(size: 34, weight: .bold))
                        .foregroundColor(.navnetYellow)
                        .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.short)
                        .font(.title2.weight(.bold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.6)
                        .padding(.trailing, 6)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(context.state.title)
                            .font(.headline)
                            .lineLimit(2)
                        Text(detail(context))
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                Image(systemName: context.state.symbol)
                    .foregroundColor(.navnetYellow)
            } compactTrailing: {
                Text(context.state.short)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
            } minimal: {
                Image(systemName: context.state.symbol)
                    .foregroundColor(.navnetYellow)
            }
            .keylineTint(.navnetYellow)
        }
    }
}

/// The lock screen: the trip, the next manoeuvre in big type, then km to go and arrival time.
struct RideLockScreenView: View {
    let context: ActivityViewContext<NavActivityAttributes>

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: context.state.symbol)
                .font(.system(size: 32, weight: .bold))
                .foregroundColor(.navnetYellow)
                .frame(width: 44, height: 44)
            VStack(alignment: .leading, spacing: 2) {
                Text(context.attributes.tripName)
                    .font(.caption.weight(.semibold))
                    .opacity(0.75)
                    .lineLimit(1)
                Text(context.state.title)
                    .font(.headline)
                    .lineLimit(2)
                Text(detail(context))
                    .font(.subheadline)
                    .opacity(0.9)
                    .lineLimit(2)
            }
            .foregroundColor(.white)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }
}

/// km to go and arrival time, flagged when the app has stopped updating it
/// (closed, or no GPS for a while) so nobody rides on old directions.
private func detail(_ context: ActivityViewContext<NavActivityAttributes>) -> String {
    if context.isStale && !context.state.arrived {
        return "Open NavNet to update · \(context.state.body)"
    }
    return context.state.body
}
