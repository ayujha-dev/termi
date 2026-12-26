use keyring::{Entry, Error as KeyringError};

use crate::error::{AppError, AppResult};

pub const KEYRING_SERVICE: &str = "com.termi.app";

pub fn keyring_account(provider: &str) -> AppResult<String> {
    if provider.is_empty()
        || !provider
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        return Err(AppError::new(
            "invalid_provider",
            format!("Invalid AI provider name: {provider}"),
        ));
    }
    Ok(format!("ai:{provider}"))
}

fn entry_for(provider: &str) -> AppResult<Entry> {
    let account = keyring_account(provider)?;
    Entry::new(KEYRING_SERVICE, &account)
        .map_err(|e| AppError::new("keyring_error", e.to_string()))
}

pub fn set_api_key(provider: &str, key: Option<&str>) -> AppResult<()> {
    let entry = entry_for(provider)?;
    match key.map(str::trim).filter(|k| !k.is_empty()) {
        Some(secret) => entry
            .set_password(secret)
            .map_err(|e| AppError::new("keyring_error", e.to_string())),
        None => match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(e) => Err(AppError::new("keyring_error", e.to_string())),
        },
    }
}

pub fn get_api_key(provider: &str) -> AppResult<Option<String>> {
    let entry = entry_for(provider)?;
    match entry.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(AppError::new("keyring_error", e.to_string())),
    }
}

pub fn has_api_key(provider: &str) -> AppResult<bool> {
    Ok(get_api_key(provider)?.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_valid_provider_accounts_and_rejects_invalid_ones() {
        assert_eq!(KEYRING_SERVICE, "com.termi.app");
        assert_eq!(
            keyring_account("openai_compat").unwrap(),
            "ai:openai_compat"
        );
        assert_eq!(keyring_account("anthropic").unwrap(), "ai:anthropic");
        assert!(keyring_account("").is_err());
        assert!(keyring_account("../evil").is_err());
        assert!(keyring_account("bad provider").is_err());
    }
}
