// Vendored from huggingface/candle candle-transformers/src/models/modernbert.rs at c68b249 (Apache-2.0 OR MIT).
// Changes for embedding models such as ibm-granite/granite-embedding-97m-multilingual-r2:
// - the backbone only (no masked-LM or classifier heads);
// - `hidden_activation` from config.json (GeGLU with "gelu", SwiGLU with "silu"),
//   where upstream hardcodes GeGLU;
// - weights with or without the `model.` prefix (a `ModernBertModel` checkpoint has none);
// - CLS pooling can skip tokens outside the last local layers’ receptive field.
// - the rotary tables cover at most `MAX_ROPE_POSITIONS` positions (windows are short).
//! ModernBERT
//!
//! - [Arxiv](https://arxiv.org/abs/2412.13663) "Smarter, Better, Faster, Longer: A Modern Bidirectional Encoder for Fast, Memory Efficient, and Long Context Finetuning and Inference"

use candle_core::{DType, Device, Module, Result, Tensor, D};
use candle_nn::{
    embedding, layer_norm_no_bias, linear_no_bias, ops::softmax_last_dim, Embedding, LayerNorm,
    Linear, VarBuilder,
};
use serde::Deserialize;

use std::sync::Arc;

/// Rotary tables are built for this many positions at most.
const MAX_ROPE_POSITIONS: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum HiddenAct {
    #[default]
    Gelu,
    Silu,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Config {
    pub vocab_size: usize,
    pub hidden_size: usize,
    pub num_hidden_layers: usize,
    pub num_attention_heads: usize,
    pub intermediate_size: usize,
    pub max_position_embeddings: usize,
    pub layer_norm_eps: f64,
    pub pad_token_id: u32,
    pub global_attn_every_n_layers: usize,
    pub global_rope_theta: f64,
    pub local_attention: usize,
    pub local_rope_theta: f64,
    #[serde(default)]
    pub hidden_activation: HiddenAct,
}

#[derive(Debug, Clone)]
struct RotaryEmbedding {
    sin: Tensor,
    cos: Tensor,
}

impl RotaryEmbedding {
    fn new(dtype: DType, config: &Config, rope_theta: f64, dev: &Device) -> Result<Self> {
        let dim = config.hidden_size / config.num_attention_heads;
        let inv_freq: Vec<_> = (0..dim)
            .step_by(2)
            .map(|i| 1f32 / rope_theta.powf(i as f64 / dim as f64) as f32)
            .collect();
        let inv_freq_len = inv_freq.len();
        let inv_freq = Tensor::from_vec(inv_freq, (1, inv_freq_len), dev)?.to_dtype(dtype)?;
        let max_seq_len = config.max_position_embeddings.min(MAX_ROPE_POSITIONS);
        let t = Tensor::arange(0u32, max_seq_len as u32, dev)?
            .to_dtype(dtype)?
            .reshape((max_seq_len, 1))?;
        let freqs = t.matmul(&inv_freq)?;
        Ok(Self {
            sin: freqs.sin()?,
            cos: freqs.cos()?,
        })
    }

    fn apply_rotary_emb_qkv(&self, q: &Tensor, k: &Tensor) -> Result<(Tensor, Tensor)> {
        let q_embed = candle_nn::rotary_emb::rope(&q.contiguous()?, &self.cos, &self.sin)?;
        let k_embed = candle_nn::rotary_emb::rope(&k.contiguous()?, &self.cos, &self.sin)?;
        Ok((q_embed, k_embed))
    }
}

#[derive(Clone)]
struct ModernBertAttention {
    qkv: Linear,
    proj: Linear,
    num_attention_heads: usize,
    attention_head_size: usize,
    rotary_emb: Arc<RotaryEmbedding>,
}

impl ModernBertAttention {
    fn load(vb: VarBuilder, config: &Config, rotary_emb: Arc<RotaryEmbedding>) -> Result<Self> {
        let num_attention_heads = config.num_attention_heads;
        let attention_head_size = config.hidden_size / config.num_attention_heads;
        let qkv = linear_no_bias(config.hidden_size, config.hidden_size * 3, vb.pp("Wqkv"))?;
        let proj = linear_no_bias(config.hidden_size, config.hidden_size, vb.pp("Wo"))?;
        Ok(Self {
            qkv,
            proj,
            num_attention_heads,
            attention_head_size,
            rotary_emb,
        })
    }

    fn forward(&self, hidden_states: &Tensor, attention_mask: &Tensor) -> Result<Tensor> {
        let (b, seq_len, d) = hidden_states.dims3()?;
        let qkv = hidden_states
            .apply(&self.qkv)?
            .reshape((
                b,
                seq_len,
                3,
                self.num_attention_heads,
                self.attention_head_size,
            ))?
            .permute((2, 0, 3, 1, 4))?;
        let q = qkv.get(0)?;
        let k = qkv.get(1)?;
        let v = qkv.get(2)?.contiguous()?;
        let (q, k) = self.rotary_emb.apply_rotary_emb_qkv(&q, &k)?;
        let scale = (self.attention_head_size as f64).powf(-0.5);
        let q = (q * scale)?;
        let att = q.matmul(&k.transpose(D::Minus2, D::Minus1)?.contiguous()?)?;
        let att = att.broadcast_add(attention_mask)?;
        let att = softmax_last_dim(&att)?;
        let xs = att.matmul(&v)?;
        let xs = xs.transpose(1, 2)?.reshape((b, seq_len, d))?;
        xs.apply(&self.proj)
    }
}

#[derive(Clone)]
struct ModernBertMLP {
    wi: Linear,
    wo: Linear,
    act: HiddenAct,
}

impl ModernBertMLP {
    fn load(vb: VarBuilder, config: &Config) -> Result<Self> {
        let wi = linear_no_bias(
            config.hidden_size,
            config.intermediate_size * 2,
            vb.pp("Wi"),
        )?;
        let wo = linear_no_bias(config.intermediate_size, config.hidden_size, vb.pp("Wo"))?;
        Ok(Self {
            wi,
            wo,
            act: config.hidden_activation,
        })
    }
}

impl Module for ModernBertMLP {
    fn forward(&self, xs: &Tensor) -> Result<Tensor> {
        let xs = xs.apply(&self.wi)?;
        let xs = xs.chunk(2, D::Minus1)?;
        // HF: Wo(act(input) * gate), input and gate the two halves of Wi.
        let input = match self.act {
            HiddenAct::Gelu => xs[0].gelu_erf()?,
            HiddenAct::Silu => candle_nn::ops::silu(&xs[0])?,
        };
        (&input * &xs[1])?.apply(&self.wo)
    }
}

#[derive(Clone)]
struct ModernBertLayer {
    attn: ModernBertAttention,
    mlp: ModernBertMLP,
    attn_norm: Option<LayerNorm>,
    mlp_norm: LayerNorm,
    uses_local_attention: bool,
}

impl ModernBertLayer {
    fn load(
        vb: VarBuilder,
        config: &Config,
        rotary_emb: Arc<RotaryEmbedding>,
        uses_local_attention: bool,
    ) -> Result<Self> {
        let attn = ModernBertAttention::load(vb.pp("attn"), config, rotary_emb)?;
        let mlp = ModernBertMLP::load(vb.pp("mlp"), config)?;
        // Layer 0 has no attention norm (Identity in HF).
        let attn_norm = if vb.contains_tensor("attn_norm.weight") {
            Some(layer_norm_no_bias(
                config.hidden_size,
                config.layer_norm_eps,
                vb.pp("attn_norm"),
            )?)
        } else {
            None
        };
        let mlp_norm =
            layer_norm_no_bias(config.hidden_size, config.layer_norm_eps, vb.pp("mlp_norm"))?;
        Ok(Self {
            attn,
            mlp,
            attn_norm,
            mlp_norm,
            uses_local_attention,
        })
    }

    fn forward(&self, xs: &Tensor, attention_mask: &Tensor, keep: usize) -> Result<Tensor> {
        let residual = xs.clone();
        let normed = match &self.attn_norm {
            Some(norm) => xs.apply(norm)?,
            None => xs.clone(),
        };
        let xs = self.attn.forward(&normed, attention_mask)?;
        let xs = (xs + residual)?.narrow(1, 0, keep)?.contiguous()?;
        let mlp_out = xs.apply(&self.mlp_norm)?.apply(&self.mlp)?;
        xs + mlp_out
    }
}

/// Additive mask `[batch, 1, 1, src]`: 0 for tokens, f32::MIN for padding.
fn prepare_4d_attention_mask(mask: &Tensor) -> Result<Tensor> {
    let mask = mask.to_dtype(DType::F32)?.unsqueeze(1)?.unsqueeze(2)?;
    (1.0 - mask)? * f32::MIN as f64
}

/// Sliding-window mask `[seq, seq]`: -inf beyond `max_distance`.
fn get_local_attention_mask(
    seq_len: usize,
    max_distance: usize,
    device: &Device,
) -> Result<Tensor> {
    let mask: Vec<_> = (0..seq_len)
        .flat_map(|i| {
            (0..seq_len).map(move |j| {
                if (j as i32 - i as i32).abs() > max_distance as i32 {
                    f32::NEG_INFINITY
                } else {
                    0.
                }
            })
        })
        .collect();
    Tensor::from_slice(&mask, (seq_len, seq_len), device)
}

/// The ModernBERT backbone: last hidden states `[batch, seq, hidden]`.
#[derive(Clone)]
pub struct ModernBert {
    word_embeddings: Embedding,
    norm: LayerNorm,
    layers: Vec<ModernBertLayer>,
    final_norm: LayerNorm,
    local_attention_size: usize,
}

impl ModernBert {
    pub fn load(vb: VarBuilder, config: &Config) -> Result<Self> {
        let vb = if vb.contains_tensor("model.embeddings.tok_embeddings.weight") {
            vb.pp("model")
        } else {
            vb
        };
        let word_embeddings = embedding(
            config.vocab_size,
            config.hidden_size,
            vb.pp("embeddings.tok_embeddings"),
        )?;
        let norm = layer_norm_no_bias(
            config.hidden_size,
            config.layer_norm_eps,
            vb.pp("embeddings.norm"),
        )?;
        let global_rotary_emb = Arc::new(RotaryEmbedding::new(
            vb.dtype(),
            config,
            config.global_rope_theta,
            vb.device(),
        )?);
        let local_rotary_emb = Arc::new(RotaryEmbedding::new(
            vb.dtype(),
            config,
            config.local_rope_theta,
            vb.device(),
        )?);
        let mut layers = Vec::with_capacity(config.num_hidden_layers);
        for layer_id in 0..config.num_hidden_layers {
            let local = layer_id % config.global_attn_every_n_layers != 0;
            layers.push(ModernBertLayer::load(
                vb.pp(format!("layers.{layer_id}")),
                config,
                if local {
                    local_rotary_emb.clone()
                } else {
                    global_rotary_emb.clone()
                },
                local,
            )?);
        }
        let final_norm = layer_norm_no_bias(
            config.hidden_size,
            config.layer_norm_eps,
            vb.pp("final_norm"),
        )?;
        Ok(Self {
            word_embeddings,
            norm,
            layers,
            final_norm,
            local_attention_size: config.local_attention,
        })
    }

    /// `ids` and `mask` (1 token, 0 padding) are `[batch, seq]`.
    pub fn forward(&self, ids: &Tensor, mask: &Tensor, cls_only: bool) -> Result<Tensor> {
        let seq_len = ids.dim(1)?;
        let radius = self.local_attention_size / 2;
        let global = prepare_4d_attention_mask(mask)?;
        let local = if seq_len > radius + 1 {
            global.broadcast_add(&get_local_attention_mask(seq_len, radius, ids.device())?)?
        } else {
            global.clone()
        };
        // After the last global layer, only tokens within one more radius
        // per remaining local layer can affect the first token. The MLP
        // and normalization operate independently on each token.
        let last_global = self.layers.iter().rposition(|l| !l.uses_local_attention);
        let mut xs = ids.apply(&self.word_embeddings)?.apply(&self.norm)?;
        for (i, layer) in self.layers.iter().enumerate() {
            let width = xs.dim(1)?;
            let attention = if !layer.uses_local_attention {
                &global
            } else if width == seq_len {
                &local
            } else {
                &local.narrow(2, 0, width)?.narrow(3, 0, width)?
            };
            let keep = if cls_only && last_global.is_some_and(|last| i >= last) {
                width.min(1 + radius * (self.layers.len() - i - 1))
            } else {
                width
            };
            xs = layer.forward(&xs, attention, keep)?;
        }
        xs.apply(&self.final_norm)
    }
}
