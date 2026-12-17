//! Signatures for the `jsonwebtoken` shim (prelude.js): HS256/384/512, RS256/384/512,
//! PS256/384/512, ES256/384, with `ring`. Keys are secrets (text or bytes) or PEM: PKCS#8 and
//! PKCS#1 private keys, SPKI and PKCS#1 public keys, X.509 certificates.

use base64::Engine as _;
use ring::rand::SystemRandom;
use ring::signature::{self, EcdsaKeyPair, KeyPair, RsaKeyPair, UnparsedPublicKey};
use x509_cert::der::Decode;

const B64URL: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;

/// The key as the script gave it: text, or the bytes of a `Buffer` (sent as base64).
pub(crate) fn key_bytes(key: &str, base64: bool) -> Vec<u8> {
    if base64 {
        base64::engine::general_purpose::STANDARD.decode(key).unwrap_or_default()
    } else {
        key.as_bytes().to_vec()
    }
}

/// `(label, DER)` of the first PEM block.
fn pem(key: &[u8]) -> Option<(String, Vec<u8>)> {
    let text = std::str::from_utf8(key).ok()?;
    let start = text.find("-----BEGIN ")?;
    let rest = &text[start + 11..];
    let label_end = rest.find("-----")?;
    let label = rest[..label_end].to_string();
    let body = &rest[label_end + 5..];
    let end = body.find("-----END")?;
    let b64: String = body[..end].lines().filter(|l| !l.contains(':')).collect::<String>().split_whitespace().collect();
    let der = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    Some((label, der))
}

enum Family {
    Hmac(ring::hmac::Algorithm),
    Rsa(&'static dyn signature::RsaEncoding, &'static signature::RsaParameters),
    Ecdsa(&'static signature::EcdsaSigningAlgorithm, &'static signature::EcdsaVerificationAlgorithm),
}

fn family(alg: &str) -> Result<Family, String> {
    Ok(match alg {
        "HS256" => Family::Hmac(ring::hmac::HMAC_SHA256),
        "HS384" => Family::Hmac(ring::hmac::HMAC_SHA384),
        "HS512" => Family::Hmac(ring::hmac::HMAC_SHA512),
        "RS256" => Family::Rsa(&signature::RSA_PKCS1_SHA256, &signature::RSA_PKCS1_2048_8192_SHA256),
        "RS384" => Family::Rsa(&signature::RSA_PKCS1_SHA384, &signature::RSA_PKCS1_2048_8192_SHA384),
        "RS512" => Family::Rsa(&signature::RSA_PKCS1_SHA512, &signature::RSA_PKCS1_2048_8192_SHA512),
        "PS256" => Family::Rsa(&signature::RSA_PSS_SHA256, &signature::RSA_PSS_2048_8192_SHA256),
        "PS384" => Family::Rsa(&signature::RSA_PSS_SHA384, &signature::RSA_PSS_2048_8192_SHA384),
        "PS512" => Family::Rsa(&signature::RSA_PSS_SHA512, &signature::RSA_PSS_2048_8192_SHA512),
        "ES256" => Family::Ecdsa(&signature::ECDSA_P256_SHA256_FIXED_SIGNING, &signature::ECDSA_P256_SHA256_FIXED),
        "ES384" => Family::Ecdsa(&signature::ECDSA_P384_SHA384_FIXED_SIGNING, &signature::ECDSA_P384_SHA384_FIXED),
        other => return Err(format!("\"{other}\" is not a supported algorithm")),
    })
}

fn rsa_key_pair(key: &[u8]) -> Result<RsaKeyPair, String> {
    let (label, der) = pem(key).ok_or("secretOrPrivateKey must be an asymmetric key when using RS256")?;
    match label.as_str() {
        "PRIVATE KEY" => RsaKeyPair::from_pkcs8(&der).map_err(|e| format!("invalid RSA private key: {e}")),
        "RSA PRIVATE KEY" => RsaKeyPair::from_der(&der).map_err(|e| format!("invalid RSA private key: {e}")),
        other => Err(format!("unsupported key type: {other}")),
    }
}

pub(crate) fn sign(alg: &str, key: &[u8], input: &[u8]) -> Result<String, String> {
    match family(alg)? {
        Family::Hmac(a) => Ok(B64URL.encode(ring::hmac::sign(&ring::hmac::Key::new(a, key), input).as_ref())),
        Family::Rsa(encoding, _) => {
            let pair = rsa_key_pair(key)?;
            let mut sig = vec![0u8; pair.public().modulus_len()];
            pair.sign(encoding, &SystemRandom::new(), input, &mut sig).map_err(|_| "RSA signing failed".to_string())?;
            Ok(B64URL.encode(sig))
        }
        Family::Ecdsa(signing, _) => {
            let (label, der) = pem(key).ok_or("secretOrPrivateKey must be an asymmetric key when using ES256")?;
            if label != "PRIVATE KEY" {
                return Err(format!("unsupported key type: {label} (use a PKCS#8 \"PRIVATE KEY\")"));
            }
            let pair = EcdsaKeyPair::from_pkcs8(signing, &der, &SystemRandom::new()).map_err(|e| format!("invalid EC private key: {e}"))?;
            let sig = pair.sign(&SystemRandom::new(), input).map_err(|_| "ECDSA signing failed".to_string())?;
            Ok(B64URL.encode(sig.as_ref()))
        }
    }
}

/// The raw public key ring verifies with: PKCS#1 `RSAPublicKey` for RSA, the point for EC.
fn public_key(key: &[u8], ec: Option<&'static signature::EcdsaSigningAlgorithm>) -> Result<Vec<u8>, String> {
    let (label, der) = pem(key).ok_or("secretOrPublicKey must be an asymmetric key")?;
    match label.as_str() {
        "PUBLIC KEY" => {
            let spki = x509_cert::spki::SubjectPublicKeyInfoRef::from_der(&der).map_err(|e| format!("invalid public key: {e}"))?;
            Ok(spki.subject_public_key.raw_bytes().to_vec())
        }
        "RSA PUBLIC KEY" => Ok(der),
        "CERTIFICATE" => {
            let cert = x509_cert::Certificate::from_der(&der).map_err(|e| format!("invalid certificate: {e}"))?;
            Ok(cert.tbs_certificate().subject_public_key_info().subject_public_key.raw_bytes().to_vec())
        }
        "PRIVATE KEY" | "RSA PRIVATE KEY" => match ec {
            Some(alg) => {
                let pair = EcdsaKeyPair::from_pkcs8(alg, &der, &SystemRandom::new()).map_err(|e| format!("invalid EC private key: {e}"))?;
                Ok(pair.public_key().as_ref().to_vec())
            }
            None => Ok(rsa_key_pair(key)?.public().as_ref().to_vec()),
        },
        other => Err(format!("unsupported key type: {other}")),
    }
}

pub(crate) fn verify(alg: &str, key: &[u8], input: &[u8], signature_b64: &str) -> Result<bool, String> {
    let Ok(sig) = B64URL.decode(signature_b64.trim_end_matches('=')) else { return Ok(false) };
    match family(alg)? {
        Family::Hmac(a) => Ok(ring::hmac::verify(&ring::hmac::Key::new(a, key), input, &sig).is_ok()),
        Family::Rsa(_, params) => {
            let pk = public_key(key, None)?;
            Ok(UnparsedPublicKey::new(params, pk).verify(input, &sig).is_ok())
        }
        Family::Ecdsa(signing, verifying) => {
            let pk = public_key(key, Some(signing))?;
            Ok(UnparsedPublicKey::new(verifying, pk).verify(input, &sig).is_ok())
        }
    }
}
