import FlimmKit
import SwiftUI

/// "SponsorBlock" for one channel: what each category does on it, where the
/// viewer wants it different from Settings — a channel whose sponsor reads
/// they like, say. *Default* follows Settings; anything else is an override
/// the server keeps per user and channel and merges into every video of it,
/// so the phone, the TV and the web all obey it (`docs/api.md`).
struct ChannelSponsorSheet: View {
    let channel: Channel
    /// Called after a save, so the channel page shows the new count.
    let onSaved: () async -> Void

    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var overrides: [String: SponsorSetting] = [:]
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if app.me?.prefs.skipSponsors == false {
                    Section {
                        Text("SponsorBlock is off in Settings, so none of this applies until it is turned back on.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    ForEach(SponsorSetting.categories, id: \.self) { category in
                        Picker(SponsorRules.label(category), selection: binding(category)) {
                            Text("Default (\(label(global(category))))").tag(SponsorSetting?.none)
                            Text("Skip").tag(SponsorSetting?.some(.skip))
                            Text("Ask").tag(SponsorSetting?.some(.ask))
                            Text("Off").tag(SponsorSetting?.some(.off))
                        }
                    }
                } footer: {
                    Text("Default follows Settings. Anything else applies to this channel only.")
                }
                if let error {
                    Section {
                        Text(error).foregroundStyle(Palette.danger)
                    }
                }
            }
            .navigationTitle("SponsorBlock")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .onAppear { overrides = channel.sponsorActions }
    }

    private func global(_ category: String) -> SponsorSetting {
        app.me?.prefs.sponsorActions[category] ?? SponsorSetting.defaults[category] ?? .off
    }

    private func label(_ setting: SponsorSetting) -> String {
        switch setting {
        case .skip: "Skip"
        case .ask: "Ask"
        case .off: "Off"
        }
    }

    /// Every change saves at once, like Settings: the whole map, because the
    /// server replaces it wholesale.
    private func binding(_ category: String) -> Binding<SponsorSetting?> {
        Binding(
            get: { overrides[category] },
            set: { value in
                let before = overrides
                overrides[category] = value
                Task { await save(reverting: before) }
            }
        )
    }

    private func save(reverting before: [String: SponsorSetting]) async {
        do {
            try await app.client.setChannelSponsorActions(channel.id, actions: overrides)
            error = nil
            await onSaved()
        } catch {
            overrides = before
            self.error = AppModel.message(for: error)
        }
    }
}
