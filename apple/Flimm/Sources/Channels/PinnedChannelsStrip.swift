import FlimmKit
import SwiftUI

/// The pinned channels as a row of avatars at the top of the Feeds screen —
/// the phone's stand-in for the web sidebar's "Channels" section, which is
/// where a pin is meant to show. The iPad lists them in its own sidebar
/// instead. Long-press one to unpin it.
struct PinnedChannelsStrip: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if !app.pinnedChannels.isEmpty {
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(app.pinnedChannels) { channel in
                        NavigationLink(value: Route.channel(channel.id)) {
                            VStack(spacing: 6) {
                                ChannelAvatar(path: channel.thumbUrl, name: channel.name, size: 56)
                                    .overlay(alignment: .topTrailing) {
                                        if channel.unseenCount > 0 {
                                            Circle()
                                                .fill(Palette.accent)
                                                .frame(width: 12, height: 12)
                                                .overlay(Circle().stroke(Palette.background, lineWidth: 2))
                                                .accessibilityHidden(true)
                                        }
                                    }
                                Text(channel.name)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                    .frame(width: 68)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(
                            channel.unseenCount > 0 ? "\(channel.name), \(channel.unseenCount) unseen" : channel.name
                        )
                        .contextMenu {
                            Button {
                                Task { await app.setChannelPinned(channel.id, pinned: false) }
                            } label: {
                                Label("Unpin", systemImage: "pin.slash")
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            .scrollIndicators(.hidden)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Pinned channels")
        }
    }
}
