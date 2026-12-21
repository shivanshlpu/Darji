import mongoose from 'mongoose';

const whatsappLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    recipientMobile: {
      type: String,
      required: true,
    },
    messageType: {
      type: String,
      default: 'text',
    },
    content: {
      type: String,
      required: true,
    },
    mediaUrl: {
      type: String,
      default: null,
    },
    status: {
      type: String,
      enum: ['pending', 'sent', 'failed'],
      default: 'pending',
    },
    retryCount: {
      type: Number,
      default: 0,
    },
    sentAt: {
      type: Date,
      default: null,
    },
    errorMessage: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Query index + 90-day TTL expiration for WhatsApp message logs
whatsappLogSchema.index({ createdAt: -1 });
whatsappLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

const WhatsappLog = mongoose.model('WhatsappLog', whatsappLogSchema);
export default WhatsappLog;
