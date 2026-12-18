import Foundation
import Security

/*
 The device token is the whole account: there is no password behind it, so
 anything that can read it can act as the player — fund a match, post a score,
 open a dispute. That rules out UserDefaults, which is a plist in the app
 container and is included in unencrypted backups.

 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` is the right class here.
 "AfterFirstUnlock" because the app does background refreshes and would
 otherwise find the token unreadable; "ThisDeviceOnly" because a credential
 that silently migrates to a restored device is a credential that outlives the
 phone it was issued to.
 */
enum Keychain {
    private static let service = "com.vantagegolf.app"

    @discardableResult
    static func set(_ value: String, for account: String) -> Bool {
        guard let data = value.data(using: .utf8) else { return false }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)

        var insert = query
        insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        return SecItemAdd(insert as CFDictionary, nil) == errSecSuccess
    }

    static func get(_ account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]

        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let string = String(data: data, encoding: .utf8)
        else { return nil }

        return string
    }

    @discardableResult
    static func delete(_ account: String) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    enum Account {
        static let deviceToken = "device-token"
        static let playerId = "player-id"
        /// Operator credential. Stored in the same place and for the same
        /// reason, but it is never fetched unless the operator console is
        /// actually open — see `OperatorStore`.
        static let adminKey = "admin-key"
    }
}
