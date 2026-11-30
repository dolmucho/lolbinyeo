-- Discord 알림: 일정을 열 때 올린 메시지 ID(신청 현황을 같은 메시지로 수정), @everyone 을 붙였는지(도배 방지)
ALTER TABLE events ADD COLUMN discord_msg_id TEXT;
ALTER TABLE events ADD COLUMN discord_pinged INTEGER DEFAULT 0;
