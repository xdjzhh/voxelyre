package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/big"
	"regexp"

	"github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common"
	tce "github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common/errors"
	"github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common/profile"
	ses "github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/ses/v20201002"
)

// ---------- 邮件验证码（腾讯云 SES） ----------
//
// 个人实名的腾讯云账号不允许 SMTP 发信，只能走 API：SendEmail + 控制台里建好的 HTML 模板。
// 模板变量只有 {{purpose}}（"账号注册" / "密码重置"）和 {{code}}，正文见 mail_templates/verify_code.html。

// codeMailer 发送验证码邮件。未配置 SES 时服务里的 mailer 为 nil：
// 验证码接口返回 503，注册不要求验证码（本地 / 测试环境）；测试里换成不发信的假实现。
type codeMailer interface {
	sendCode(ctx context.Context, to, purpose, code string) error
}

type sesConfig struct {
	secretID, secretKey, region, from string
	templateID                        uint64
}

// purposeText 是模板变量 {{purpose}} 的取值
var purposeText = map[string]string{"register": "账号注册", "reset": "密码重置"}

var digitCodePattern = regexp.MustCompile(`^\d{6}$`)

// newDigitCode 生成 6 位数字验证码（前补零）
func newDigitCode() string {
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	return fmt.Sprintf("%06d", n.Int64())
}

type tencentSES struct {
	cfg    sesConfig
	client *ses.Client
}

func newTencentSES(cfg sesConfig) (*tencentSES, error) {
	clientProfile := profile.NewClientProfile()
	// 发信是同步调用，SES 没响应时别拖住请求
	clientProfile.HttpProfile.ReqTimeout = 10
	client, err := ses.NewClient(common.NewCredential(cfg.secretID, cfg.secretKey), cfg.region, clientProfile)
	if err != nil {
		return nil, err
	}
	return &tencentSES{cfg: cfg, client: client}, nil
}

// sendCode 用模板发一封验证码邮件；错误信息里不带验证码本身。
func (m *tencentSES) sendCode(ctx context.Context, to, purpose, code string) error {
	data, err := json.Marshal(map[string]string{"purpose": purposeText[purpose], "code": code})
	if err != nil {
		return err
	}
	request := ses.NewSendEmailRequest()
	request.FromEmailAddress = common.StringPtr(m.cfg.from)
	request.Destination = common.StringPtrs([]string{to})
	request.Subject = common.StringPtr("听与说 Voxelyre 验证码")
	request.Template = &ses.Template{TemplateID: common.Uint64Ptr(m.cfg.templateID), TemplateData: common.StringPtr(string(data))}
	response, err := m.client.SendEmailWithContext(ctx, request)
	if err != nil {
		var sdkErr *tce.TencentCloudSDKError
		if errors.As(err, &sdkErr) {
			return fmt.Errorf("ses %s: %s (requestId=%s)", sdkErr.Code, sdkErr.Message, sdkErr.RequestId)
		}
		return err
	}
	if response.Response != nil && response.Response.MessageId != nil {
		log.Printf("[AUTH_MAIL] sent purpose=%s messageId=%s", purpose, *response.Response.MessageId)
	}
	return nil
}
